package project

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

const currentProjectLocation = `select attempt.body from project_directory location
 join project_directory_attempt attempt on attempt.command_id=location.command_id`

func normalizeLocation(input ProjectLocationInput) (ProjectLocationInput, error) {
	input.Path = strings.TrimSpace(input.Path)
	if input.UseExistingRepository && input.Path == "" {
		return input, problem("invalid_argument", "复用已有仓库时必须填写本地路径")
	}
	if input.Path != "" && !(strings.HasPrefix(input.Path, "/") || drivePath.MatchString(input.Path) || strings.HasPrefix(input.Path, `\\`)) {
		return input, problem("invalid_argument", "请填写执行节点上的绝对路径")
	}
	return input, nil
}

func requireOwnedNode(ctx context.Context, q queryer, userID, nodeID string) error {
	var allowed bool
	if err := q.QueryRowContext(ctx, "select exists(select 1 from node_identity where owner_id=? and id=?)", userID, nodeID).Scan(&allowed); err != nil {
		return err
	}
	if !allowed {
		return problem("forbidden", "请选择自己的执行节点")
	}
	return nil
}

func (s *Service) ProjectLocations(ctx context.Context, projectID string) ([]ProjectLocation, error) {
	user, err := requestUser(ctx)
	if err != nil {
		return nil, err
	}
	if _, err := memberProject(ctx, s.db, projectID, user.ID); err != nil {
		return nil, err
	}
	return many[ProjectLocation](ctx, s.db, currentProjectLocation+`
 join node_identity node on node.id=location.node_id join project_member member on member.project_id=location.project_id and member.user_id=node.owner_id
 where location.project_id=? and node.owner_id=? order by location.rowid`, projectID, user.ID)
}

func (s *Service) SetProjectLocation(ctx context.Context, projectID, nodeID string, input ProjectLocationInput) (ProjectLocation, error) {
	input, err := normalizeLocation(input)
	if err != nil {
		return ProjectLocation{}, err
	}
	return s.changeProjectLocation(ctx, projectID, nodeID, input, "")
}

func (s *Service) RetryProjectLocation(ctx context.Context, projectID, nodeID, commandID string) (ProjectLocation, error) {
	if strings.TrimSpace(commandID) == "" {
		return ProjectLocation{}, problem("invalid_argument", "重试必须指定当前准备请求")
	}
	return s.changeProjectLocation(ctx, projectID, nodeID, ProjectLocationInput{}, commandID)
}

func (s *Service) changeProjectLocation(ctx context.Context, projectID, nodeID string, input ProjectLocationInput, retryID string) (ProjectLocation, error) {
	var location ProjectLocation
	user, err := requestUser(ctx)
	if err != nil {
		return location, err
	}
	err = s.change(ctx, func(tx *sql.Tx) error {
		project, err := memberProject(ctx, tx, projectID, user.ID)
		if err != nil {
			return err
		}
		if err := requireOwnedNode(ctx, tx, user.ID, nodeID); err != nil {
			return err
		}
		current, err := many[ProjectLocation](ctx, tx, currentProjectLocation+" where location.project_id=? and location.node_id=?", projectID, nodeID)
		if err != nil {
			return err
		}
		if len(current) > 0 {
			location = current[0]
		}
		if retryID != "" {
			var known bool
			if err := tx.QueryRowContext(ctx, "select exists(select 1 from project_directory_attempt where command_id=? and project_id=? and node_id=?)", retryID, projectID, nodeID).Scan(&known); err != nil {
				return err
			}
			if !known {
				return problem("conflict", "准备请求不属于此项目和节点")
			}
			if location.CommandID != retryID || location.State != "failed" {
				return nil
			}
			input = location.ProjectLocationInput
		} else if location.CommandID != "" && location.ProjectLocationInput == input {
			return nil
		}
		location, err = queueProjectLocation(ctx, tx, project, nodeID, input)
		if err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `update workspace set location_command_id=?
 where node_id=? and state='queued' and json_extract(body,'$.repository')='' and thread_id in (select id from thread where project_id=?)`, location.CommandID, nodeID, projectID)
		return err
	})
	return location, err
}

func queueProjectLocation(ctx context.Context, tx *sql.Tx, project Project, nodeID string, input ProjectLocationInput) (ProjectLocation, error) {
	location := ProjectLocation{ProjectID: project.ID, NodeID: nodeID, ProjectLocationInput: input, CommandID: id("directory"), State: "queued"}
	request := p.PrepareProject{
		CommandID: location.CommandID, NodeID: nodeID, ProjectID: project.ID, ProjectName: project.Name,
		Directory: input.Path, RemoteURL: project.RemoteRepository, UseLocal: input.UseExistingRepository,
	}
	body, err := json.Marshal(request)
	if err != nil {
		return location, err
	}
	if err := save(ctx, tx, "insert into project_directory_attempt(command_id,project_id,node_id,state,request,body) values(?,?,?,?,?,?)",
		location, location.CommandID, project.ID, nodeID, location.State, string(body)); err != nil {
		return location, err
	}
	_, err = tx.ExecContext(ctx, `insert into project_directory(project_id,node_id,command_id) values(?,?,?)
 on conflict(project_id,node_id) do update set command_id=excluded.command_id`, project.ID, nodeID, location.CommandID)
	return location, err
}

func (s *Service) PendingProjectLocations(ctx context.Context, nodeID string) ([]p.PrepareProject, error) {
	return many[p.PrepareProject](ctx, s.db, `select attempt.request from project_directory_attempt attempt
 join node_identity node on node.id=attempt.node_id join project_member member on member.project_id=attempt.project_id and member.user_id=node.owner_id
 where attempt.node_id=? and (attempt.state='preparing' or (attempt.state='queued' and exists
 (select 1 from project_directory location where location.command_id=attempt.command_id)))
 order by attempt.rowid`, nodeID)
}

func (s *Service) MarkProjectLocationDispatched(ctx context.Context, request p.PrepareProject) (bool, error) {
	dispatched := false
	err := s.change(ctx, func(tx *sql.Tx) error {
		rows, err := many[ProjectLocation](ctx, tx, `select attempt.body from project_directory_attempt attempt
 join node_identity node on node.id=attempt.node_id join project_member member on member.project_id=attempt.project_id and member.user_id=node.owner_id
 where attempt.command_id=? and attempt.node_id=? and (attempt.state='preparing' or (attempt.state='queued' and exists
 (select 1 from project_directory location where location.command_id=attempt.command_id)))`, request.CommandID, request.NodeID)
		if err != nil || len(rows) == 0 {
			return err
		}
		location := rows[0]
		if location.State != "preparing" {
			location.State = "preparing"
			body, err := json.Marshal(location)
			if err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, "update project_directory_attempt set state=?,body=? where command_id=?", location.State, string(body), request.CommandID); err != nil {
				return err
			}
		}
		dispatched = true
		return nil
	})
	return dispatched, err
}

func (s *Service) AcceptProjectLocationResult(ctx context.Context, nodeID, messageID string, result p.ProjectPrepared) error {
	if err := result.Validate(); err != nil {
		return problem("invalid_argument", err.Error())
	}
	if result.NodeID != nodeID || strings.TrimSpace(messageID) == "" {
		return problem("conflict", "项目目录准备结果的节点关联无效")
	}
	encoded, err := json.Marshal(result)
	if err != nil {
		return err
	}
	return s.change(ctx, func(tx *sql.Tx) error {
		var body string
		var oldResult, oldMessageID sql.NullString
		err := tx.QueryRowContext(ctx, `select body,result,result_message_id from project_directory_attempt
 where command_id=? and node_id=? and project_id=?`, result.CommandID, nodeID, result.ProjectID).Scan(&body, &oldResult, &oldMessageID)
		if err == sql.ErrNoRows {
			return problem("conflict", "项目目录结果没有对应的准备请求")
		}
		if err != nil {
			return err
		}
		if oldResult.Valid {
			if oldResult.String != string(encoded) || oldMessageID.String != messageID {
				return problem("conflict", "同一项目目录准备请求不能产生不同结果")
			}
			return nil
		}
		var location ProjectLocation
		if err := json.Unmarshal([]byte(body), &location); err != nil {
			return err
		}
		if location.State != "preparing" {
			return problem("conflict", "项目目录准备请求尚未派发")
		}
		location.State, location.ResolvedPath, location.Git, location.Failure = result.State, result.Directory, result.Git, result.Failure
		stored, err := json.Marshal(location)
		if err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, "update project_directory_attempt set state=?,body=?,result=?,result_message_id=? where command_id=?",
			location.State, string(stored), string(encoded), messageID, result.CommandID)
		return err
	})
}
