package project

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func workspaceRequest(workspace Workspace) p.PrepareWorkspace {
	return p.PrepareWorkspace{CommandID: workspace.CommandID, NodeID: workspace.NodeID, ProjectID: workspace.ProjectID, WorkspaceID: workspace.ID, ThreadID: workspace.ThreadID, Repository: workspace.Repository}
}

func ensureWorkspace(ctx context.Context, tx *sql.Tx, threadID, nodeID string) error {
	var exists bool
	if err := tx.QueryRowContext(ctx, "select exists(select 1 from workspace where thread_id=? and node_id=?)", threadID, nodeID).Scan(&exists); err != nil {
		return err
	}
	if exists {
		return nil
	}
	project, err := one[Project](ctx, tx, "select project.body from project join thread on thread.project_id=project.id where thread.id=?", threadID)
	if err != nil {
		return err
	}
	locations, err := many[ProjectLocation](ctx, tx, currentProjectLocation+" where location.project_id=? and location.node_id=?", project.ID, nodeID)
	if err != nil {
		return err
	}
	var location ProjectLocation
	if len(locations) == 0 {
		location, err = queueProjectLocation(ctx, tx, project, nodeID, ProjectLocationInput{})
		if err != nil {
			return err
		}
	} else {
		location = locations[0]
	}
	workspace := Workspace{ID: id("workspace"), ThreadID: threadID, ProjectID: project.ID, NodeID: nodeID, CommandID: id("prepare"), State: "queued", CreatedAt: now()}
	workspace.UpdatedAt = workspace.CreatedAt
	if err := save(ctx, tx, "insert into workspace(id,thread_id,node_id,location_command_id,command_id,state,body) values(?,?,?,?,?,?,?)", workspace, workspace.ID, workspace.ThreadID, workspace.NodeID, location.CommandID, workspace.CommandID, workspace.State); err != nil {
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
		if input.NodeID == "" {
			return problem("invalid_argument", "重试必须指定准备请求的执行节点")
		}
		if err := requireOwnedNode(ctx, tx, user.ID, input.NodeID); err != nil {
			return err
		}
		workspace, err = one[Workspace](ctx, tx, "select body from workspace where thread_id=? and node_id=?", threadID, input.NodeID)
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

func (s *Service) PendingWorkspaceRequests(ctx context.Context, registration p.Register) ([]p.PrepareWorkspace, error) {
	workspaces, err := many[Workspace](ctx, s.db, `select json_set(workspace.body,'$.repository',json_extract(location.body,'$.resolvedPath')) from workspace
 join project_directory_attempt location on location.command_id=workspace.location_command_id and location.state='ready'
 join thread on thread.id=workspace.thread_id join project_member
 on project_member.project_id=thread.project_id and project_member.user_id=thread.owner_id
 where workspace.node_id=? and workspace.state in ('queued','preparing') order by workspace.rowid`, registration.NodeID)
	if err != nil {
		return nil, err
	}
	requests := []p.PrepareWorkspace{}
	for _, workspace := range workspaces {
		requests = append(requests, workspaceRequest(workspace))
	}
	return requests, nil
}

func (s *Service) MarkWorkspaceDispatched(ctx context.Context, request p.PrepareWorkspace) (bool, error) {
	current := false
	err := s.change(ctx, func(tx *sql.Tx) error {
		workspace, err := one[Workspace](ctx, tx, `select json_set(workspace.body,'$.repository',json_extract(location.body,'$.resolvedPath'))
 from workspace join project_directory_attempt location on location.command_id=workspace.location_command_id where workspace.id=? and location.state='ready'`, request.WorkspaceID)
		if failure, ok := err.(*Error); ok && failure.Code == "not_found" {
			return nil
		}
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
		stored, err := json.Marshal(request)
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, "update workspace_attempt set dispatched=1,request=? where command_id=?", string(stored), request.CommandID); err != nil {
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
		if result.State == "ready" {
			var git bool
			if err := tx.QueryRowContext(ctx, `select coalesce(json_extract(location.body,'$.git'),0)
 from workspace join project_directory_attempt location on location.command_id=workspace.location_command_id where workspace.id=?`, workspace.ID).Scan(&git); err != nil {
				return err
			}
			if git == result.NonGit {
				return problem("conflict", "工作区类型与准备好的项目目录不匹配")
			}
		}
		workspace.State, workspace.Cwd, workspace.BaseRevision, workspace.Failure = result.State, result.Cwd, result.BaseRevision, result.Failure
		workspace.UpdatedAt = now()
		if _, err := tx.ExecContext(ctx, "update workspace_attempt set result=?,result_message_id=? where command_id=?", string(encoded), messageID, result.CommandID); err != nil {
			return err
		}
		return saveWorkspace(ctx, tx, workspace)
	})
}
