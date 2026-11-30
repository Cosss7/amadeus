package project

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"reflect"
	"strings"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

type threadToolOperation struct {
	Input        json.RawMessage `json:"input"`
	ParamsDigest string          `json:"undecodedParamsDigest,omitempty"`
	Result       json.RawMessage `json:"result,omitempty"`
	Failure      *Error          `json:"failure,omitempty"`
}

func (s *Service) handleThreadToolWrite(ctx context.Context, request p.ThreadToolRequest) (any, error) {
	var operation threadToolOperation
	err := s.change(ctx, func(tx *sql.Tx) error {
		run, work, err := toolRun(ctx, tx, request)
		if err != nil {
			return err
		}
		if run.Dispatch.Config.Role != "router" {
			return problem("forbidden", "Worker Agent 只能通过发帖工具在自己的 Thread 发帖")
		}
		operationID := strings.TrimSpace(request.Input.OperationID)
		if operationID == "" || len(operationID) > 256 {
			return problem("invalid_argument", "修改操作需要有效的 operationId")
		}
		input := request.Input
		input.OperationID = ""
		previous, err := many[threadToolOperation](ctx, tx, "select body from thread_tool_operation where run_id=? and operation_id=?", run.ID, operationID)
		if err != nil {
			return err
		}
		if len(previous) > 0 {
			operation = previous[0]
			matches, err := operation.matches(input)
			if err != nil {
				return err
			}
			if !matches {
				return problem("conflict", "同一操作身份不能用于不同的工具请求")
			}
			return nil
		}
		operation.ParamsDigest = input.UndecodedParamsDigest()
		if operation.ParamsDigest != "" {
			operation.Input, err = json.Marshal(p.ThreadToolWire{Action: input.Action(), ThreadID: input.ThreadID})
		} else {
			operation.Input, err = json.Marshal(input)
		}
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, "savepoint thread_tool_write"); err != nil {
			return err
		}
		result, err := applyRouterThreadTool(ctx, tx, run, work, input)
		if err != nil {
			if !errors.As(err, &operation.Failure) {
				return err
			}
			if _, err := tx.ExecContext(ctx, "rollback to thread_tool_write"); err != nil {
				return err
			}
		} else {
			operation.Result, err = json.Marshal(result)
			if err != nil {
				return err
			}
		}
		if _, err := tx.ExecContext(ctx, "release thread_tool_write"); err != nil {
			return err
		}
		return save(ctx, tx, "insert into thread_tool_operation(run_id,operation_id,body) values(?,?,?)", operation, run.ID, operationID)
	})
	if err != nil {
		return nil, threadToolError(err)
	}
	if operation.Failure != nil {
		return nil, threadToolError(operation.Failure)
	}
	return operation.Result, nil
}

func (operation threadToolOperation) matches(input p.ThreadToolInput) (bool, error) {
	var original p.ThreadToolInput
	if err := json.Unmarshal(operation.Input, &original); err != nil {
		if operation.Failure != nil {
			return false, nil
		}
		return false, err
	}
	digest := operation.ParamsDigest
	if digest == "" {
		digest = original.UndecodedParamsDigest()
	}
	if incoming := input.UndecodedParamsDigest(); digest != "" || incoming != "" {
		return digest == incoming && input.Action() == original.Action() && input.ThreadID == original.ThreadID, nil
	}
	return reflect.DeepEqual(original, input), nil
}

func applyRouterThreadTool(ctx context.Context, tx *sql.Tx, run Run, work Work, input p.ThreadToolInput) (any, error) {
	invalid, _ := input.Operation.(*p.InvalidThreadToolOperation)
	action := input.Action()
	if action == "prepare_worker_context" {
		if work.PreparesWorkID == "" {
			return nil, problem("forbidden", "只有准备 Worker 上下文的工作可以提交选择")
		}
		if input.ThreadID != "" {
			return nil, problem("invalid_argument", "上下文准备使用原交办的 Thread，请省略 threadId")
		}
		if invalid != nil {
			return nil, problem(invalid.Failure.Code, invalid.Failure.Message)
		}
		return prepareWorkerContext(ctx, tx, work, input.Operation.(*p.PrepareWorkerContext).WorkerContextSelection)
	}
	if work.PreparesWorkID != "" {
		return nil, problem("forbidden", "本轮只能读取讨论并提交 Worker 的上下文选择")
	}
	projectID := run.Dispatch.Execution.ProjectID
	author := Author{Kind: "agent", ID: run.Dispatch.Execution.AgentID, Name: routerAgentName}
	if action == "create_thread" {
		if invalid != nil {
			return nil, problem(invalid.Failure.Code, invalid.Failure.Message)
		}
		return createRouterThread(ctx, tx, projectID, author, *input.Operation.(*p.CreateThread))
	}
	thread, err := loadThread(ctx, tx, input.ThreadID)
	if err != nil {
		return nil, err
	}
	if thread.ProjectID != projectID {
		return nil, problem("forbidden", "Router Agent 只能修改本项目的 Thread")
	}
	if invalid != nil {
		return nil, problem(invalid.Failure.Code, invalid.Failure.Message)
	}
	switch params := input.Operation.(type) {
	case *p.UpdateThread:
		return updateThread(ctx, tx, thread, *params)
	case *p.PublishPost:
		binding, err := routerWorkerTarget(ctx, tx, thread.ID, params.Mention, false)
		if err != nil {
			return nil, err
		}
		post, err := publishPost(ctx, tx, thread.ID, author, nil, params.Body, binding, "")
		if err != nil {
			return nil, err
		}
		return post, setPostedWorkerContext(ctx, tx, post, params.WorkerContext)
	case *p.EditPost:
		if params.PostID == "" {
			return nil, problem("invalid_argument", "编辑 Post 需要指定 postId")
		}
		return editPost(ctx, tx, thread, params.PostID, params.Body, author)
	case *p.CloseThread:
		return closeRouterThread(ctx, tx, run, thread, author, params.FinalBody)
	case *p.ReopenThread:
		return reopenThread(ctx, tx, thread)
	default:
		return nil, problem("forbidden", "Router Agent 无权执行此 Thread 操作")
	}
}

func createRouterThread(ctx context.Context, tx *sql.Tx, projectID string, author Author, params p.CreateThread) (any, error) {
	title, err := validateThreadTitle(params.Title)
	if err != nil {
		return nil, err
	}
	tags, err := normalizeThreadTags(params.Tags)
	if err != nil {
		return nil, err
	}
	if _, err := loadProject(ctx, tx, projectID); err != nil {
		return nil, err
	}
	thread := Thread{ID: id("thread"), ProjectID: projectID, CreatorID: author.ID, Title: title, Tags: tags, CreatedAt: now()}
	clientID := id("router-create")
	creation, err := json.Marshal(CreateThreadInput{ClientID: clientID, ProjectID: projectID, Title: title, Tags: tags, Body: params.Body, Mention: params.Mention})
	if err != nil {
		return nil, err
	}
	if err := save(ctx, tx, "insert into thread(id,project_id,client_id,creation_input,body) values(?,?,?,?,?)", thread, thread.ID, projectID, clientID, string(creation)); err != nil {
		return nil, err
	}
	binding, err := routerWorkerTarget(ctx, tx, thread.ID, params.Mention, true)
	if err != nil {
		return nil, err
	}
	post, err := publishPost(ctx, tx, thread.ID, author, nil, params.Body, binding, "")
	if err != nil {
		return nil, err
	}
	if err := setPostedWorkerContext(ctx, tx, post, params.WorkerContext); err != nil {
		return nil, err
	}
	return struct {
		Thread Thread `json:"thread"`
		Post   Post   `json:"post"`
	}{thread, post}, nil
}

func routerWorkerTarget(ctx context.Context, tx *sql.Tx, threadID string, mention *MentionInput, firstPost bool) (*mentionBinding, error) {
	if mention != nil && mention.Kind != "registered_agent" && mention.Kind != "thread_agent" {
		return nil, problem("invalid_argument", "交办需要指定注册 Agent 或目标 Thread 的参与者")
	}
	return selectMention(ctx, tx, threadID, mention, firstPost)
}

func closeRouterThread(ctx context.Context, tx *sql.Tx, run Run, thread Thread, author Author, body string) (Thread, error) {
	if thread.ID != run.ThreadID {
		if body != "" {
			return thread, problem("invalid_argument", "只有关闭触发 Thread 时才填写最终回复")
		}
		return closeThread(ctx, tx, thread, "")
	}
	if thread.ClosedAt != "" {
		return thread, nil
	}
	if run.FinalPostID != "" {
		return thread, problem("conflict", "本轮已经发布最终回复")
	}
	post, err := publishPost(ctx, tx, thread.ID, author, "final:"+run.ID, body, nil, "")
	if err != nil {
		return thread, err
	}
	closed, err := closeThread(ctx, tx, thread, run.WorkID)
	if err != nil {
		return thread, err
	}
	run.FinalPostID = post.ID
	return closed, saveRun(ctx, tx, run)
}
