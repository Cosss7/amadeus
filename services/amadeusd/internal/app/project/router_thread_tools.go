package project

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

type threadToolOperation struct {
	Input   p.ThreadToolInput `json:"input"`
	Result  json.RawMessage   `json:"result,omitempty"`
	Failure *Error            `json:"failure,omitempty"`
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
		operationID := strings.TrimSpace(request.OperationID)
		if operationID == "" || len(operationID) > 256 {
			return problem("invalid_argument", "修改操作需要有效的 operationId")
		}
		input := p.ThreadToolInput{Action: request.Action, ThreadID: request.ThreadID, Params: request.Params}
		previous, err := many[threadToolOperation](ctx, tx, "select body from thread_tool_operation where run_id=? and operation_id=?", run.ID, operationID)
		if err != nil {
			return err
		}
		if len(previous) > 0 {
			operation = previous[0]
			original, err := json.Marshal(operation.Input)
			if err != nil {
				return err
			}
			incoming, err := json.Marshal(input)
			if err != nil {
				return err
			}
			if !bytes.Equal(original, incoming) {
				return problem("conflict", "同一操作身份不能用于不同的工具请求")
			}
			return nil
		}
		operation.Input = input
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

func applyRouterThreadTool(ctx context.Context, tx *sql.Tx, run Run, work Work, input p.ThreadToolInput) (any, error) {
	if input.Action == "prepare_worker_context" {
		if work.PreparesWorkID == "" {
			return nil, problem("forbidden", "只有准备 Worker 上下文的工作可以提交选择")
		}
		if input.ThreadID != "" {
			return nil, problem("invalid_argument", "上下文准备使用原交办的 Thread，请省略 threadId")
		}
		var selection workerContextSelection
		if err := decodeThreadToolParams(input.Params, &selection); err != nil {
			return nil, err
		}
		return prepareWorkerContext(ctx, tx, work, selection)
	}
	if work.PreparesWorkID != "" {
		return nil, problem("forbidden", "本轮只能读取讨论并提交 Worker 的上下文选择")
	}
	projectID := run.Dispatch.Execution.ProjectID
	author := Author{Kind: "agent", ID: run.Dispatch.Execution.AgentID, Name: routerAgentName}
	if input.Action == "create_thread" {
		return createRouterThread(ctx, tx, projectID, work.InitiatorID, author, input.Params)
	}
	thread, err := ownedThread(ctx, tx, input.ThreadID, work.InitiatorID)
	if err != nil {
		return nil, err
	}
	if thread.ProjectID != projectID {
		return nil, problem("forbidden", "Router Agent 只能修改本项目的 Thread")
	}
	switch input.Action {
	case "update_thread":
		var update ThreadUpdate
		if err := decodeThreadToolParams(input.Params, &update); err != nil {
			return nil, err
		}
		return updateThread(ctx, tx, thread, update)
	case "publish_post":
		var params struct {
			Body          string                  `json:"body"`
			Mention       *MentionInput           `json:"mention"`
			WorkerContext *workerContextSelection `json:"workerContext"`
		}
		if err := decodeThreadToolParams(input.Params, &params); err != nil {
			return nil, err
		}
		binding, err := routerWorkerTarget(ctx, tx, thread.ID, work.InitiatorID, params.Mention, false)
		if err != nil {
			return nil, err
		}
		post, err := publishPost(ctx, tx, thread.ID, author, work.InitiatorID, nil, params.Body, binding, "")
		if err != nil {
			return nil, err
		}
		return post, setPostedWorkerContext(ctx, tx, post, params.WorkerContext)
	case "edit_post":
		var params struct {
			PostID string `json:"postId"`
			Body   string `json:"body"`
		}
		if err := decodeThreadToolParams(input.Params, &params); err != nil {
			return nil, err
		}
		if params.PostID == "" {
			return nil, problem("invalid_argument", "编辑 Post 需要指定 postId")
		}
		return editPost(ctx, tx, thread, params.PostID, params.Body, author)
	case "close_thread":
		var params struct {
			FinalBody string `json:"finalBody"`
		}
		if err := decodeThreadToolParams(input.Params, &params); err != nil {
			return nil, err
		}
		return closeRouterThread(ctx, tx, run, work, thread, author, params.FinalBody)
	case "reopen_thread":
		if err := decodeThreadToolParams(input.Params, &struct{}{}); err != nil {
			return nil, err
		}
		return reopenThread(ctx, tx, thread)
	default:
		return nil, problem("forbidden", "Router Agent 无权执行此 Thread 操作")
	}
}

func createRouterThread(ctx context.Context, tx *sql.Tx, projectID, ownerID string, author Author, raw json.RawMessage) (any, error) {
	var params struct {
		Title         string                  `json:"title"`
		Tags          []string                `json:"tags"`
		Body          string                  `json:"body"`
		Mention       *MentionInput           `json:"mention"`
		WorkerContext *workerContextSelection `json:"workerContext"`
	}
	if err := decodeThreadToolParams(raw, &params); err != nil {
		return nil, err
	}
	title, err := validateThreadTitle(params.Title)
	if err != nil {
		return nil, err
	}
	tags, err := normalizeThreadTags(params.Tags)
	if err != nil {
		return nil, err
	}
	if _, err := ownedProject(ctx, tx, projectID, ownerID); err != nil {
		return nil, err
	}
	thread := Thread{ID: id("thread"), ProjectID: projectID, CreatorID: author.ID, Title: title, Tags: tags, CreatedAt: now()}
	clientID := id("router-create")
	creation, err := json.Marshal(CreateThreadInput{ClientID: clientID, ProjectID: projectID, Title: title, Tags: tags, Body: params.Body, Mention: params.Mention})
	if err != nil {
		return nil, err
	}
	if err := save(ctx, tx, "insert into thread(id,project_id,owner_id,client_id,creation_input,body) values(?,?,?,?,?,?)", thread, thread.ID, projectID, ownerID, clientID, string(creation)); err != nil {
		return nil, err
	}
	binding, err := routerWorkerTarget(ctx, tx, thread.ID, ownerID, params.Mention, true)
	if err != nil {
		return nil, err
	}
	post, err := publishPost(ctx, tx, thread.ID, author, ownerID, nil, params.Body, binding, "")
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

func routerWorkerTarget(ctx context.Context, tx *sql.Tx, threadID, ownerID string, mention *MentionInput, firstPost bool) (*mentionBinding, error) {
	if mention != nil && mention.Kind != "registered_agent" && mention.Kind != "thread_agent" {
		return nil, problem("invalid_argument", "交办需要指定注册 Agent 或目标 Thread 的参与者")
	}
	return selectMention(ctx, tx, threadID, ownerID, mention, firstPost)
}

func closeRouterThread(ctx context.Context, tx *sql.Tx, run Run, work Work, thread Thread, author Author, body string) (Thread, error) {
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
	post, err := publishPost(ctx, tx, thread.ID, author, work.InitiatorID, "final:"+run.ID, body, nil, "")
	if err != nil {
		return thread, err
	}
	closed, err := closeThread(ctx, tx, thread, work.ID)
	if err != nil {
		return thread, err
	}
	run.FinalPostID = post.ID
	return closed, saveRun(ctx, tx, run)
}
