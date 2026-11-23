package project

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func workspaceRequest(workspace Workspace) p.PrepareWorkspace {
	return p.PrepareWorkspace{CommandID: workspace.CommandID, NodeID: workspace.NodeID, ProjectID: workspace.ProjectID, WorkspaceID: workspace.ID, Repository: workspace.Repository}
}

func ensureWorkspace(ctx context.Context, tx *sql.Tx, thread Thread, project Project) error {
	var exists bool
	if err := tx.QueryRowContext(ctx, "select exists(select 1 from workspace where thread_id=?)", thread.ID).Scan(&exists); err != nil {
		return err
	}
	if exists {
		return nil
	}
	workspace := Workspace{ID: thread.ID, ThreadID: thread.ID, ProjectID: project.ID, NodeID: project.NodeID, Repository: project.Repository, CommandID: id("prepare"), State: "queued", CreatedAt: now()}
	workspace.UpdatedAt = workspace.CreatedAt
	if err := save(ctx, tx, "insert into workspace(id,thread_id,node_id,command_id,state,body) values(?,?,?,?,?,?)", workspace, workspace.ID, thread.ID, workspace.NodeID, workspace.CommandID, workspace.State); err != nil {
		return err
	}
	return addWorkspaceAttempt(ctx, tx, workspace)
}

func addWorkspaceAttempt(ctx context.Context, tx *sql.Tx, workspace Workspace) error {
	request, err := json.Marshal(workspaceRequest(workspace))
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, "insert into workspace_attempt(command_id,workspace_id,request) values(?,?,?)", workspace.CommandID, workspace.ID, string(request))
	return err
}

func saveWorkspace(ctx context.Context, tx *sql.Tx, workspace Workspace) error {
	body, err := json.Marshal(workspace)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, "update workspace set command_id=?,state=?,body=? where id=?", workspace.CommandID, workspace.State, string(body), workspace.ID)
	return err
}

// Retry uses the failed command as its operation identity. Replaying the same
// retry, including after another attempt fails, cannot start a third attempt.
func (s *Service) RetryWorkspace(ctx context.Context, threadID string, input RetryWorkspaceInput) (Workspace, error) {
	var workspace Workspace
	user, err := requestUser(ctx)
	if err != nil {
		return workspace, err
	}
	input.CommandID = strings.TrimSpace(input.CommandID)
	if input.CommandID == "" {
		return workspace, problem("invalid_argument", "重试必须指定当前准备请求")
	}
	err = s.change(ctx, func(tx *sql.Tx) error {
		thread, err := memberThread(ctx, tx, threadID, user.ID)
		if err != nil {
			return err
		}
		if thread.CreatorID != user.ID {
			return problem("forbidden", "只有工作区所属成员可以重试准备")
		}
		workspace, err = one[Workspace](ctx, tx, "select body from workspace where thread_id=?", threadID)
		if err != nil {
			return err
		}
		var count int
		if err := tx.QueryRowContext(ctx, "select count(*) from workspace_attempt where command_id=? and workspace_id=?", input.CommandID, workspace.ID).Scan(&count); err != nil {
			return err
		}
		if count != 1 {
			return problem("conflict", "准备请求不属于当前 Thread")
		}
		if workspace.CommandID != input.CommandID || workspace.State != "failed" {
			return nil
		}
		workspace.CommandID, workspace.State, workspace.Failure = id("prepare"), "queued", nil
		workspace.UpdatedAt = now()
		if err := saveWorkspace(ctx, tx, workspace); err != nil {
			return err
		}
		return addWorkspaceAttempt(ctx, tx, workspace)
	})
	return workspace, err
}

// PendingWorkspaceRequests only exposes the authenticated node's current grants.
// A newly saved project can wait for the CLI authorization sync without failing.
func (s *Service) PendingWorkspaceRequests(ctx context.Context, registration p.Register) ([]p.PrepareWorkspace, error) {
	workspaces, err := many[Workspace](ctx, s.db, `select workspace.body from workspace
 join thread on thread.id=workspace.thread_id join project_member
 on project_member.project_id=thread.project_id and project_member.user_id=thread.owner_id
 where workspace.node_id=? and workspace.state in ('queued','preparing') order by workspace.rowid`, registration.NodeID)
	if err != nil {
		return nil, err
	}
	requests := []p.PrepareWorkspace{}
	for _, workspace := range workspaces {
		for _, grant := range registration.Projects {
			if grant.ID == workspace.ProjectID && grant.Repository == workspace.Repository {
				requests = append(requests, workspaceRequest(workspace))
				break
			}
		}
	}
	return requests, nil
}

func (s *Service) MarkWorkspaceDispatched(ctx context.Context, request p.PrepareWorkspace) (bool, error) {
	current := false
	err := s.change(ctx, func(tx *sql.Tx) error {
		workspace, err := one[Workspace](ctx, tx, "select body from workspace where id=?", request.WorkspaceID)
		if err != nil {
			return err
		}
		if workspaceRequest(workspace) != request || (workspace.State != "queued" && workspace.State != "preparing") {
			return nil
		}
		var allowed bool
		if err := tx.QueryRowContext(ctx, `select exists(select 1 from thread join project_member
 on project_member.project_id=thread.project_id and project_member.user_id=thread.owner_id where thread.id=?)`,
			workspace.ThreadID).Scan(&allowed); err != nil {
			return err
		}
		if !allowed {
			return nil
		}
		if _, err := tx.ExecContext(ctx, "update workspace_attempt set dispatched=1 where command_id=?", request.CommandID); err != nil {
			return err
		}
		if workspace.State != "preparing" {
			workspace.State, workspace.UpdatedAt = "preparing", now()
			if err := saveWorkspace(ctx, tx, workspace); err != nil {
				return err
			}
		}
		current = true
		return nil
	})
	return current, err
}

// AcceptWorkspaceResult commits the fact and current resource together. Its
// caller may ack only after this transaction commits.
func (s *Service) AcceptWorkspaceResult(ctx context.Context, nodeID, messageID string, result p.WorkspacePrepared) error {
	if err := result.Validate(); err != nil {
		return problem("invalid_argument", err.Error())
	}
	if result.NodeID != nodeID || strings.TrimSpace(messageID) == "" {
		return problem("conflict", "工作区结果的节点关联无效")
	}
	return s.change(ctx, func(tx *sql.Tx) error {
		var rawRequest string
		var oldResult, oldMessageID sql.NullString
		var dispatched bool
		if err := tx.QueryRowContext(ctx, "select request,result,result_message_id,dispatched from workspace_attempt where command_id=?", result.CommandID).Scan(&rawRequest, &oldResult, &oldMessageID, &dispatched); err != nil {
			if err == sql.ErrNoRows {
				return problem("conflict", "没有对应的工作区准备请求")
			}
			return err
		}
		var request p.PrepareWorkspace
		if err := json.Unmarshal([]byte(rawRequest), &request); err != nil {
			return err
		}
		if !dispatched || request.NodeID != nodeID || request.ProjectID != result.ProjectID || request.WorkspaceID != result.WorkspaceID || request.Repository != result.Repository {
			return problem("conflict", "工作区结果与原准备请求不匹配")
		}
		encoded, err := json.Marshal(result)
		if err != nil {
			return err
		}
		if oldResult.Valid {
			if oldResult.String != string(encoded) || oldMessageID.String != messageID {
				return problem("conflict", "同一准备请求不能产生不同结果")
			}
			return nil
		}
		var messageCount int
		if err := tx.QueryRowContext(ctx, "select count(*) from workspace_attempt where result_message_id=?", messageID).Scan(&messageCount); err != nil {
			return err
		}
		if messageCount != 0 {
			return problem("conflict", "工作区结果消息身份冲突")
		}
		workspace, err := one[Workspace](ctx, tx, "select body from workspace where id=?", request.WorkspaceID)
		if err != nil {
			return err
		}
		if workspace.CommandID != result.CommandID || workspace.State != "preparing" {
			return problem("conflict", "工作区结果不属于当前准备请求")
		}
		workspace.State, workspace.Cwd, workspace.BaseRevision, workspace.Failure = result.State, result.Cwd, result.BaseRevision, result.Failure
		workspace.UpdatedAt = now()
		if _, err := tx.ExecContext(ctx, "update workspace_attempt set result=?,result_message_id=? where command_id=?", string(encoded), messageID, result.CommandID); err != nil {
			return err
		}
		return saveWorkspace(ctx, tx, workspace)
	})
}
