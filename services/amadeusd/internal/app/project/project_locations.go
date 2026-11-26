package project

import (
	"context"
	"database/sql"
	"encoding/json"
	"regexp"
	"strings"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

const currentProjectLocation = `select attempt.body from project_directory location
 join project_directory_attempt attempt on attempt.command_id=location.command_id`

var drivePath = regexp.MustCompile(`^[A-Za-z]:[/\\]`)

func normalizeProjectPath(path string) (string, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return "", problem("invalid_argument", "请选择已有的本地项目目录")
	}
	if !(strings.HasPrefix(path, "/") || drivePath.MatchString(path) || strings.HasPrefix(path, `\\`)) {
		return "", problem("invalid_argument", "请填写项目目录的绝对路径")
	}
	return path, nil
}

func (s *Service) ProjectLocation(ctx context.Context, projectID string) (ProjectLocation, error) {
	user, err := requestUser(ctx)
	if err != nil {
		return ProjectLocation{}, err
	}
	return one[ProjectLocation](ctx, s.db, currentProjectLocation+`
 join project on project.id=location.project_id
 where location.project_id=? and project.creator_id=?`, projectID, user.ID)
}

func (s *Service) SetProjectLocation(ctx context.Context, projectID, path string) (ProjectLocation, error) {
	path, err := normalizeProjectPath(path)
	if err != nil {
		return ProjectLocation{}, err
	}
	return s.changeProjectLocation(ctx, projectID, path, "")
}

func (s *Service) RetryProjectLocation(ctx context.Context, projectID, commandID string) (ProjectLocation, error) {
	if strings.TrimSpace(commandID) == "" {
		return ProjectLocation{}, problem("invalid_argument", "重试必须指定当前准备请求")
	}
	return s.changeProjectLocation(ctx, projectID, "", commandID)
}

func (s *Service) changeProjectLocation(ctx context.Context, projectID, path, retryID string) (ProjectLocation, error) {
	var location ProjectLocation
	user, err := requestUser(ctx)
	if err != nil {
		return location, err
	}
	err = s.change(ctx, func(tx *sql.Tx) error {
		if _, err := ownedProject(ctx, tx, projectID, user.ID); err != nil {
			return err
		}
		current, err := many[ProjectLocation](ctx, tx, currentProjectLocation+" where location.project_id=?", projectID)
		if err != nil {
			return err
		}
		if len(current) > 0 {
			location = current[0]
		}
		if retryID != "" {
			var known bool
			if err := tx.QueryRowContext(ctx, "select exists(select 1 from project_directory_attempt where command_id=? and project_id=?)", retryID, projectID).Scan(&known); err != nil {
				return err
			}
			if !known {
				return problem("conflict", "准备请求不属于此项目")
			}
			if location.CommandID != retryID || location.State != "failed" {
				return nil
			}
			path, err = normalizeProjectPath(location.Path)
			if err != nil {
				return err
			}
		} else if location.CommandID != "" && location.Path == path {
			return nil
		}
		location, err = queueProjectLocation(ctx, tx, projectID, path)
		if err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `update workspace set location_command_id=?
 where state='queued' and json_extract(body,'$.repository')='' and thread_id in (select id from thread where project_id=?)`, location.CommandID, projectID)
		return err
	})
	return location, err
}

func queueProjectLocation(ctx context.Context, tx *sql.Tx, projectID, path string) (ProjectLocation, error) {
	location := ProjectLocation{ProjectID: projectID, Path: path, CommandID: id("directory"), State: "queued"}
	request := p.PrepareProject{CommandID: location.CommandID, ProjectID: projectID, Directory: path}
	body, err := json.Marshal(request)
	if err != nil {
		return location, err
	}
	if err := save(ctx, tx, "insert into project_directory_attempt(command_id,project_id,state,request,body) values(?,?,?,?,?)",
		location, location.CommandID, projectID, location.State, string(body)); err != nil {
		return location, err
	}
	_, err = tx.ExecContext(ctx, `insert into project_directory(project_id,command_id) values(?,?)
 on conflict(project_id) do update set command_id=excluded.command_id`, projectID, location.CommandID)
	return location, err
}

func (s *Service) PendingProjectLocations(ctx context.Context) ([]p.PrepareProject, error) {
	return many[p.PrepareProject](ctx, s.db, `select attempt.request from project_directory_attempt attempt
 where attempt.state='preparing' or (attempt.state='queued' and exists
 (select 1 from project_directory location where location.command_id=attempt.command_id))
 order by attempt.rowid`)
}

func (s *Service) MarkProjectLocationDispatched(ctx context.Context, request p.PrepareProject) (bool, error) {
	dispatched := false
	err := s.change(ctx, func(tx *sql.Tx) error {
		rows, err := many[ProjectLocation](ctx, tx, `select attempt.body from project_directory_attempt attempt
 where attempt.command_id=? and attempt.project_id=? and (attempt.state='preparing' or (attempt.state='queued' and exists
 (select 1 from project_directory location where location.command_id=attempt.command_id)))`, request.CommandID, request.ProjectID)
		if err != nil || len(rows) == 0 {
			return err
		}
		location := rows[0]
		if location.Path != request.Directory {
			return nil
		}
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

func (s *Service) AcceptProjectLocationResult(ctx context.Context, messageID string, result p.ProjectPrepared) error {
	if err := result.Validate(); err != nil {
		return problem("invalid_argument", err.Error())
	}
	if strings.TrimSpace(messageID) == "" {
		return problem("conflict", "项目目录准备结果缺少消息身份")
	}
	encoded, err := json.Marshal(result)
	if err != nil {
		return err
	}
	return s.acceptOutboxFact(ctx, messageID, func(tx *sql.Tx) error {
		var body string
		var oldResult, oldMessageID sql.NullString
		err := tx.QueryRowContext(ctx, `select body,result,result_message_id from project_directory_attempt
 where command_id=? and project_id=?`, result.CommandID, result.ProjectID).Scan(&body, &oldResult, &oldMessageID)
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
