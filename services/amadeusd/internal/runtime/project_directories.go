package runtime

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"path/filepath"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/workspace"
)

type projectCommand struct {
	Request   p.PrepareProject   `json:"request"`
	MessageID string             `json:"messageId"`
	Result    *p.ProjectPrepared `json:"result,omitempty"`
}

type projectDirectory struct {
	projectID, directory string
	git                  bool
}

func (r *Runtime) prepareProjectCommand(request p.PrepareProject) error {
	if request.NodeID != r.config.NodeID {
		return fmt.Errorf("project preparation targets another node")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return engine.ErrClosed
	}
	if _, exists, err := r.journal.get(request.CommandID); err != nil {
		return err
	} else if exists {
		return engine.ErrConflict
	}
	if _, exists, err := r.journal.getWorkspaceCommand(request.CommandID); err != nil {
		return err
	} else if exists {
		return engine.ErrConflict
	}
	command, exists, err := r.journal.getProjectCommand(request.CommandID)
	if err != nil {
		return err
	}
	if exists {
		if command.Request != request {
			return engine.ErrConflict
		}
		if command.Result != nil {
			if err := r.journal.putProjectCommand(command); err != nil {
				return err
			}
			r.notify()
			return nil
		}
	} else {
		command = projectCommand{Request: request, MessageID: "project-" + newID()}
		if err := r.journal.putProjectCommand(command); err != nil {
			return err
		}
	}
	if r.workspaceTasks[request.CommandID] {
		return nil
	}
	r.workspaceTasks[request.CommandID] = true
	r.wg.Add(1)
	go func() {
		defer r.wg.Done()
		defer func() { r.mu.Lock(); delete(r.workspaceTasks, request.CommandID); r.mu.Unlock() }()
		r.runProjectCommand(command)
	}()
	return nil
}

func (r *Runtime) runProjectCommand(command projectCommand) {
	// Keep the binding check and the successful journal commit serialized.
	r.projectPreparation.Lock()
	defer r.projectPreparation.Unlock()
	r.mu.Lock()
	roots := r.config.Roots
	r.mu.Unlock()
	directory, git, err := r.prepareProjectDirectory(command.Request, roots)
	if r.ctx.Err() != nil {
		return
	}
	result := p.ProjectPrepared{CommandID: command.Request.CommandID, NodeID: command.Request.NodeID, ProjectID: command.Request.ProjectID, State: "ready"}
	if err != nil {
		result.State = "failed"
		result.Failure = &p.Failure{Code: "project_directory_unavailable", Message: workspace.UserMessage(err)}
		log.Printf("project directory preparation %s failed: %v", command.Request.CommandID, err)
	} else {
		result.Directory, result.Git = directory, git
	}
	command.Result = &result
	if err := r.journal.putProjectCommand(command); err != nil {
		log.Printf("persist project directory preparation: %v", err)
		return
	}
	r.notify()
}

func (r *Runtime) prepareProjectDirectory(request p.PrepareProject, roots []string) (string, bool, error) {
	if err := r.ctx.Err(); err != nil {
		return "", false, err
	}
	directory, err := workspace.ProjectPath(roots, request.Directory)
	if err != nil {
		return "", false, err
	}
	bindings, err := r.journal.projectDirectories("")
	if err != nil {
		return "", false, err
	}
	for _, binding := range bindings {
		if binding.projectID != request.ProjectID && workspace.SameDirectory(directory, binding.directory) {
			return "", false, &workspace.PreparationError{Message: "此目录已经绑定到节点上的另一个项目，请更换目录"}
		}
	}
	git, err := workspace.Git(r.config.GitBin).ProjectDirectory(r.ctx, directory)
	return directory, git, err
}

func (j *journal) getProjectCommand(id string) (projectCommand, bool, error) {
	var command projectCommand
	var body []byte
	err := j.db.QueryRow("select body from project_directory_command where id=?", id).Scan(&body)
	if errors.Is(err, sql.ErrNoRows) {
		return command, false, nil
	}
	if err != nil {
		return command, false, err
	}
	err = json.Unmarshal(body, &command)
	return command, true, err
}

func (j *journal) projectCommands() ([]projectCommand, error) {
	rows, err := j.db.Query("select body from project_directory_command")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var commands []projectCommand
	for rows.Next() {
		var command projectCommand
		var body []byte
		if err := rows.Scan(&body); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(body, &command); err != nil {
			return nil, err
		}
		commands = append(commands, command)
	}
	return commands, rows.Err()
}

func (j *journal) projectDirectories(projectID string) ([]projectDirectory, error) {
	query := "select project_id, path, git from runtime_project_directory"
	var args []any
	if projectID != "" {
		query += " where project_id=?"
		args = append(args, projectID)
	}
	rows, err := j.db.Query(query+" order by rowid", args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var directories []projectDirectory
	for rows.Next() {
		var dir projectDirectory
		if err := rows.Scan(&dir.projectID, &dir.directory, &dir.git); err != nil {
			return nil, err
		}
		directories = append(directories, dir)
	}
	return directories, rows.Err()
}

func (j *journal) boundProjectDirectory(projectID, directory string) (projectDirectory, error) {
	bindings, err := j.projectDirectories(projectID)
	if err != nil {
		return projectDirectory{}, err
	}
	for _, binding := range bindings {
		current, err := filepath.EvalSymlinks(binding.directory)
		if err == nil && current == binding.directory && workspace.SameDirectory(directory, current) {
			return binding, nil
		}
	}
	return projectDirectory{}, &workspace.PreparationError{Message: "项目工作目录尚未在此节点准备，请检查项目目录设置", Cause: fmt.Errorf("project is not locally authorized for this directory")}
}

func (j *journal) putProjectCommand(command projectCommand) error {
	body, err := json.Marshal(command)
	if err != nil {
		return err
	}
	var frame []byte
	if command.Result != nil {
		frame, err = p.Encode(command.MessageID, command.Result)
		if err != nil {
			return err
		}
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	tx, err := j.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	saved, err := tx.Exec(`insert into project_directory_command(id, body, completed) values(?,?,?)
on conflict(id) do update set body=excluded.body, completed=excluded.completed where project_directory_command.completed=0`,
		command.Request.CommandID, body, command.Result != nil)
	if err != nil {
		return err
	}
	updated, err := saved.RowsAffected()
	if err != nil {
		return err
	}
	if updated != 0 && command.Result != nil && command.Result.State == "ready" {
		if _, err := tx.Exec(`insert into runtime_project_directory(path, project_id, git, default_directory, cloned_from) values(?,?,?,0,'')
on conflict(path) do update set git=excluded.git where project_id=excluded.project_id`,
			command.Result.Directory, command.Request.ProjectID, command.Result.Git); err != nil {
			return err
		}
	}
	if command.Result != nil {
		if _, err := tx.Exec("insert into outbox(id,frame) values(?,?) on conflict(id) do nothing", command.MessageID, frame); err != nil {
			return err
		}
	}
	return tx.Commit()
}
