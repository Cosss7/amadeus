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
Post 最多包含一个实际提及，目标须来自 mentionTargets；不带提及则只记录交流，不触发新工作。发帖不会结束当前工作，提问后仍需正常结束本轮；用户之后可通过你的临时名字回答。
本轮完整最终回复会自动发布，无需为同一份最终回复再次调用发帖工具。`

func agentMentionTargets(ctx context.Context, tx *sql.Tx, threadID, ownerID string) ([]Mention, error) {
	agents, err := many[RegisteredAgent](ctx, tx, "select body from registered_agent where owner_id=? order by rowid", ownerID)
	if err != nil {
		return nil, err
	}
	participants, err := many[Participant](ctx, tx, `select participant.body from participant
 join registered_agent on registered_agent.id=participant.registered_agent_id
 where participant.thread_id=? and registered_agent.owner_id=? order by participant.rowid`, threadID, ownerID)
	if err != nil {
		return nil, err
	}
	targets := make([]Mention, 0, len(agents)+len(participants))
	for _, agent := range agents {
		targets = append(targets, Mention{Kind: "registered_agent", ID: agent.ID, Name: agent.Name})
	}
	for _, participant := range participants {
		targets = append(targets, Mention{Kind: "participant", ID: participant.ID, Name: participant.Name})
	}
	return targets, nil
}

// Agent-authored Posts use the directory frozen with the originating Run.
// A name added after dispatch cannot authorize a mention on that Run.
func publishRunPost(ctx context.Context, tx *sql.Tx, run Run, author Author, initiatorID, clientID, body string) (Post, error) {
	var allowed bool
	if err := tx.QueryRowContext(ctx, `select exists(select 1 from thread
 join project_member member on member.project_id=thread.project_id and member.user_id=thread.owner_id
 join participant on participant.thread_id=thread.id and participant.id=? and participant.session_id=?
 join registered_agent agent on agent.id=participant.registered_agent_id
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
	var input *MentionInput
	if len(names) == 1 {
		for _, target := range run.MentionTargets {
			if target.Name != names[0] {
				continue
			}
			if input != nil {
				return Post{}, problem("conflict", "原工作中的提及名字存在冲突：@"+names[0])
			}
			input = &MentionInput{Kind: target.Kind, ID: target.ID}
		}
		if input == nil {
			return Post{}, problem("invalid_argument", "提及对象不在原工作的可调用目录中：@"+names[0])
		}
	}
	binding, err := selectMention(ctx, tx, run.ThreadID, initiatorID, input, false)
	if err != nil {
		return Post{}, err
	}
	return publishPost(ctx, tx, run.ThreadID, author, initiatorID, clientID, body, binding)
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
		participant, err := one[Participant](ctx, tx, "select body from participant where id=? and thread_id=? and session_id=?", request.Execution.AgentID, run.ThreadID, request.Execution.SessionID)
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
		if work.AccessRevoked {
			err = problem("forbidden", "项目成员权限已撤销")
		} else {
			post, err = publishRunPost(ctx, tx, run, Author{Kind: "agent", ID: participant.ID, Name: participant.Name}, work.InitiatorID, clientID, request.Body)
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
