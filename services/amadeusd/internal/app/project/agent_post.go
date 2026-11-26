package project

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

type agentPostOperation struct {
	Request   p.AgentPostRequest `json:"request"`
	Result    p.AgentPostResult  `json:"result"`
	CreatedAt string             `json:"createdAt"`
}

const agentPostInstructions = `需要在工作中发布进展、问题或交接时，调用执行环境提供的发帖工具。
AMADEUS_POST_COMMAND 是 amadeusd 的绝对路径，AMADEUS_INVOCATION_FILE 是当前活动的调用配置路径，由工具自动读取。不要修改调用配置或自行指定作者、Thread。
Bash 示例："$AMADEUS_POST_COMMAND" post --id progress-1 --body '进展正文'
PowerShell 示例：& $env:AMADEUS_POST_COMMAND post --id progress-1 --body '进展正文'
每次独立发帖使用不同的 --id。同一次操作重试必须保持相同 --id 和正文；若校验被拒，按工具返回的具体错误修正正文，并使用新的 --id 重新发布。
Post 最多包含一个实际提及，目标须来自 mentionTargets。不带提及则只记录交流。
需要用户回答或作决定时，在 Post 中用 @ 加 mentionTargets 中 kind 为 user 的目标名发问。这会将问题放到用户首页，用户答复后由当前 Thread Agent 接续工作。发帖后继续正常结束本轮。
本轮完整最终回复会自动发布，无需为同一份最终回复再次调用发帖工具。`

func agentMentionTargets(ctx context.Context, tx *sql.Tx, threadID, ownerID string) ([]Mention, error) {
	agents, err := agents(ctx, tx, ownerID)
	if err != nil {
		return nil, err
	}
	threadAgents, err := many[ThreadAgent](ctx, tx, `select thread_agent.body from thread_agent
 join registered_agent on registered_agent.id=thread_agent.registered_agent_id
 where thread_agent.thread_id=? and registered_agent.owner_id=? order by thread_agent.rowid`, threadID, ownerID)
	if err != nil {
		return nil, err
	}
	targets := make([]Mention, 0, len(agents)+len(threadAgents)+1)
	names := make(map[string]bool, len(agents)+len(threadAgents))
	for _, agent := range agents {
		targets = append(targets, Mention{Kind: "registered_agent", ID: agent.ID, Name: agent.Name})
		names[agent.Name] = true
	}
	for _, threadAgent := range threadAgents {
		targets = append(targets, Mention{Kind: "thread_agent", ID: threadAgent.ID, Name: threadAgent.Name})
		names[threadAgent.Name] = true
	}
	var displayName string
	if err := tx.QueryRowContext(ctx, "select display_name from local_identity where id=?", ownerID).Scan(&displayName); err != nil {
		return nil, err
	}
	name := displayName
	for suffix := 2; names[name]; suffix++ {
		name = fmt.Sprintf("%s-%d", displayName, suffix)
	}
	return append(targets, Mention{Kind: "user", ID: ownerID, Name: name}), nil
}

// Agent-authored Posts use the directory frozen with the originating Run.
// A name added after dispatch cannot authorize a mention on that Run.
func publishRunPost(ctx context.Context, tx *sql.Tx, run Run, author Author, initiatorID, clientID, body string) (Post, error) {
	if run.Dispatch.Config.Role == "router" {
		thread, err := ownedThread(ctx, tx, run.ThreadID, initiatorID)
		if err != nil {
			return Post{}, err
		}
		if thread.ProjectID != run.Dispatch.Execution.ProjectID || author.ID != "router-"+initiatorID {
			return Post{}, problem("forbidden", "原工作已无权在当前 Thread 发帖")
		}
		return publishPost(ctx, tx, run.ThreadID, author, initiatorID, clientID, body, nil, "")
	}
	var allowed bool
	if err := tx.QueryRowContext(ctx, `select exists(select 1 from thread
 join thread_agent on thread_agent.thread_id=thread.id and thread_agent.id=? and thread_agent.session_id=?
 join registered_agent agent on agent.id=thread_agent.registered_agent_id
 where thread.id=? and thread.owner_id=? and agent.owner_id=thread.owner_id and agent.id=? and agent.node_id=?)`,
		run.Dispatch.Execution.AgentID, run.Dispatch.Execution.SessionID, run.ThreadID, initiatorID, run.RegisteredAgentID, run.Dispatch.Execution.NodeID).Scan(&allowed); err != nil {
		return Post{}, err
	}
	if !allowed {
		return Post{}, problem("forbidden", "原工作已无权在当前 Thread 发帖")
	}
	names, err := postMentions(body)
	if err != nil {
		return Post{}, err
	}
	var mention *Mention
	if len(names) == 1 {
		for _, target := range run.MentionTargets {
			if target.Name != names[0] {
				continue
			}
			if mention != nil {
				return Post{}, problem("conflict", "原工作中的提及名字存在冲突：@"+names[0])
			}
			mention = &target
		}
		if mention == nil {
			return Post{}, problem("invalid_argument", "提及对象不在原工作的可调用目录中：@"+names[0])
		}
	}
	if mention == nil {
		return publishPost(ctx, tx, run.ThreadID, author, initiatorID, clientID, body, nil, "")
	}
	if mention.Kind == "user" {
		if mention.ID != initiatorID {
			return Post{}, problem("forbidden", "只能提及当前 Thread 的本机用户")
		}
		return publishPost(ctx, tx, run.ThreadID, author, initiatorID, clientID, body, &mentionBinding{Mention: *mention}, "")
	}
	input := &MentionInput{Kind: mention.Kind, ID: mention.ID}
	binding, err := selectMention(ctx, tx, run.ThreadID, initiatorID, input, false)
	if err != nil {
		return Post{}, err
	}
	return publishPost(ctx, tx, run.ThreadID, author, initiatorID, clientID, body, binding, "")
}

func runAuthor(ctx context.Context, tx *sql.Tx, run Run) (Author, error) {
	if run.Dispatch.Config.Role == "router" {
		return Author{Kind: "agent", ID: run.Dispatch.Execution.AgentID, Name: routerAgentName}, nil
	}
	threadAgent, err := one[ThreadAgent](ctx, tx, "select body from thread_agent where id=? and thread_id=? and session_id=?", run.Dispatch.Execution.AgentID, run.ThreadID, run.Dispatch.Execution.SessionID)
	return Author{Kind: "agent", ID: threadAgent.ID, Name: threadAgent.Name}, err
}

// The node admits new requests only in the originating activity's scope. Its
// durable outbox can deliver the request after that activity's terminal facts.
func (s *Service) AcceptPostRequest(ctx context.Context, nodeID, messageID string, request p.AgentPostRequest) (p.AgentPostResult, error) {
	var result p.AgentPostResult
	if messageID == "" {
		return result, problem("invalid_argument", "发帖消息身份不能为空")
	}
	encoded, err := p.Encode("agent-post", request)
	if err != nil {
		return result, err
	}
	if request.Execution.NodeID != nodeID {
		return result, problem("conflict", "发帖请求属于其他节点")
	}
	identity, err := json.Marshal([]string{nodeID, request.RequestID})
	if err != nil {
		return result, err
	}
	key := "agent-post:" + string(identity)
	err = s.change(ctx, func(tx *sql.Tx) error {
		run, err := one[Run](ctx, tx, "select body from execution_run where id=?", request.Execution.RunID)
		if err != nil {
			return err
		}
		if !run.Sent || run.Dispatch.Execution != request.Execution || run.Dispatch.CommandID != request.CommandID {
			return problem("conflict", "发帖请求与原派发不匹配")
		}
		if run.InstanceID != "" && run.InstanceID != request.InstanceID {
			return problem("conflict", "发帖请求改变执行实例")
		}
		if _, err := storeFact(ctx, tx, nodeID, messageID, key, encoded); err != nil {
			return err
		}
		previous, err := many[agentPostOperation](ctx, tx, "select body from agent_post_operation where node_id=? and request_id=?", nodeID, request.RequestID)
		if err != nil {
			return err
		}
		if len(previous) != 0 {
			result = previous[0].Result
			return nil
		}
		if run.Rejected {
			return problem("conflict", "已拒绝的执行不能发帖")
		}
		if run.Result != nil && run.Result.SessionNotCreated {
			return problem("conflict", "未创建的工作会话不能调用发帖工具")
		}
		work, err := one[Work](ctx, tx, "select body from work where id=?", run.WorkID)
		if err != nil {
			return err
		}
		author, err := runAuthor(ctx, tx, run)
		if err != nil {
			return err
		}
		session, err := one[Session](ctx, tx, "select body from session where id=?", request.Execution.SessionID)
		if err != nil {
			return err
		}
		// The tool scope belongs to an actual native instance. Even when its
		// earlier receipts are missing, this name must never create a replacement.
		session.MayExist = true
		if err := saveSession(ctx, tx, session); err != nil {
			return err
		}
		result = p.AgentPostResult{RequestID: request.RequestID, CommandID: request.CommandID, Execution: request.Execution, InstanceID: request.InstanceID}
		if _, err := tx.ExecContext(ctx, "savepoint agent_post_publication"); err != nil {
			return err
		}
		clientID := fmt.Sprintf("active:%x", sha256.Sum256(identity))
		var post Post
		if work.PreparesWorkID != "" {
			err = problem("forbidden", "准备 Worker 上下文时只能提交上下文选择")
		} else {
			post, err = publishRunPost(ctx, tx, run, author, work.InitiatorID, clientID, request.Body)
		}
		if err != nil {
			var business *Error
			if !errors.As(err, &business) || business.Code != "invalid_argument" && business.Code != "conflict" && business.Code != "forbidden" {
				return err
			}
			if _, err := tx.ExecContext(ctx, "rollback to agent_post_publication"); err != nil {
				return err
			}
			result.Failure = &p.Failure{Code: business.Code, Message: business.Message}
		} else {
			result.PostID = post.ID
		}
		if _, err := tx.ExecContext(ctx, "release agent_post_publication"); err != nil {
			return err
		}
		if err := result.Validate(); err != nil {
			return err
		}
		if run.InstanceID == "" {
			run.InstanceID = request.InstanceID
		}
		run.NativeObserved = true
		if err := saveRun(ctx, tx, run); err != nil {
			return err
		}
		operation := agentPostOperation{Request: request, Result: result, CreatedAt: now()}
		return save(ctx, tx, "insert into agent_post_operation(node_id,request_id,run_id,body) values(?,?,?,?)", operation, nodeID, request.RequestID, run.ID)
	})
	if err != nil {
		return p.AgentPostResult{}, err
	}
	return result, nil
}
