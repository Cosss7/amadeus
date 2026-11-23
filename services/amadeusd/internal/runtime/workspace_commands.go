package runtime

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"sync"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/workspace"
)

type workspaceCommand struct {
	Request     p.PrepareWorkspace   `json:"request"`
	Fingerprint string               `json:"fingerprint"`
	MessageID   string               `json:"messageId"`
	Result      *p.WorkspacePrepared `json:"result,omitempty"`
	Diagnostic  string               `json:"diagnostic,omitempty"`
}

func (r *Runtime) prepareWorkspaceCommand(request p.PrepareWorkspace) error {
	if request.NodeID != r.config.NodeID {
		return fmt.Errorf("workspace preparation targets another node")
	}
	fingerprint, err := p.Encode("command", request)
	if err != nil {
		return err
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
	if _, exists, err := r.journal.getProjectCommand(request.CommandID); err != nil {
		return err
	} else if exists {
		return engine.ErrConflict
	}
	command, exists, err := r.journal.getWorkspaceCommand(request.CommandID)
	if err != nil {
		return err
	}
	if exists {
		if command.Fingerprint != string(fingerprint) {
			return engine.ErrConflict
		}
		if command.Result != nil {
			if err := r.journal.putWorkspaceCommand(command, true); err != nil {
				return err
			}
			r.notify()
			return nil
		}
	} else {
		command = workspaceCommand{Request: request, Fingerprint: string(fingerprint), MessageID: "workspace-" + newID()}
		// This identity is durable before Plan or Ensure can touch the repository.
		if err := r.journal.putWorkspaceCommand(command, false); err != nil {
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
		r.runWorkspaceCommand(command)
	}()
	return nil
}

func (r *Runtime) runWorkspaceCommand(command workspaceCommand) {
	request := command.Request
	r.mu.Lock()
	err := r.allowRepository(request.NodeID, request.ProjectID, request.Repository)
	r.mu.Unlock()
	result := p.WorkspacePrepared{CommandID: request.CommandID, NodeID: request.NodeID, ProjectID: request.ProjectID, WorkspaceID: request.WorkspaceID, Repository: request.Repository}
	if err != nil {
		result.State = "failed"
		result.Failure = &p.Failure{Code: "local_policy", Message: workspace.UserMessage(err)}
	} else {
		var resource workspace.Resource
		resource, err = r.ensureWorkspace(r.ctx, request.ProjectID, request.WorkspaceID, request.Repository, request.ThreadID)
		if err != nil {
			result.State = "failed"
			result.Failure = &p.Failure{Code: "workspace_unavailable", Message: workspace.UserMessage(err)}
		} else {
			result.State, result.Cwd, result.BaseRevision, result.NonGit = "ready", resource.Cwd, resource.BaseRevision, resource.NonGit
		}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	// Shutdown leaves an interrupted preparation pending. On redelivery the
	// persisted resource is verified, rather than inventing a failed outcome.
	if r.ctx.Err() != nil {
		return
	}
	command.Result = &result
	if err != nil {
		command.Diagnostic = err.Error()
		log.Printf("workspace preparation %s failed: %v", request.CommandID, err)
	}
	if err := r.journal.putWorkspaceCommand(command, true); err != nil {
		log.Printf("persist workspace preparation: %v", err)
		return
	}
	r.notify()
}

func (r *Runtime) ensureWorkspace(ctx context.Context, projectID, workspaceID, repository, threadID string) (workspace.Resource, error) {
	key := workspace.Key(projectID, workspaceID)
	r.mu.Lock()
	lock := r.workspaceLocks[key]
	if lock == nil {
		lock = &sync.Mutex{}
		r.workspaceLocks[key] = lock
	}
	r.mu.Unlock()
	lock.Lock()
	defer lock.Unlock()
	if err := ctx.Err(); err != nil {
		return workspace.Resource{}, err
	}
	resource, exists, err := r.journal.getWorkspace(key)
	if err != nil {
		return resource, err
	}
	git := workspace.Git(r.config.GitBin)
	if !exists {
		directories, err := r.journal.projectDirectories(projectID)
		if err != nil {
			return resource, err
		}
		// Fixtures and standalone routes with a static repository grant retain
		// Git behavior. The personal directory binding determines new workspaces.
		nonGit := false
		for _, directory := range directories {
			if workspace.SameDirectory(directory.directory, repository) {
				nonGit = !directory.git
				break
			}
		}
		if nonGit {
			if threadID == "" {
				return resource, fmt.Errorf("non-Git workspace requires a prepared thread directory")
			}
			resource, err = workspace.PlanDirectory(repository, projectID, workspaceID, threadID)
		} else {
			resource, err = git.Plan(ctx, repository, projectID, workspaceID)
		}
		if err != nil {
			return resource, err
		}
		if err := r.journal.putWorkspace(resource); err != nil {
			return resource, err
		}
	}
	if resource.NonGit && threadID != "" && resource.ThreadID != threadID {
		return resource, engine.ErrConflict
	}
	resource, err = git.Ensure(ctx, resource, repository)
	if err != nil {
		return resource, err
	}
	if err := r.journal.putWorkspace(resource); err != nil {
		return resource, err
	}
	return resource, nil
}

func (j *journal) getWorkspaceCommand(id string) (workspaceCommand, bool, error) {
	var command workspaceCommand
	var body []byte
	err := j.db.QueryRow("select body from workspace_command where id=?", id).Scan(&body)
	if errors.Is(err, sql.ErrNoRows) {
		return command, false, nil
	}
	if err != nil {
		return command, false, err
	}
	err = json.Unmarshal(body, &command)
	return command, true, err
}

func (j *journal) workspaceCommands() ([]workspaceCommand, error) {
	rows, err := j.db.Query("select body from workspace_command order by rowid")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	commands := []workspaceCommand{}
	for rows.Next() {
		var command workspaceCommand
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

func (j *journal) putWorkspaceCommand(command workspaceCommand, publish bool) error {
	body, err := json.Marshal(command)
	if err != nil {
		return err
	}
	var frame []byte
	if publish {
		if command.Result == nil {
			return fmt.Errorf("workspace result is required before publication")
		}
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
	if _, err := tx.Exec("insert into workspace_command(id,body) values(?,?) on conflict(id) do update set body=excluded.body", command.Request.CommandID, body); err != nil {
		return err
	}
	if publish {
		if _, err := tx.Exec("insert into outbox(id,frame) values(?,?) on conflict(id) do nothing", command.MessageID, frame); err != nil {
			return err
		}
	}
	return tx.Commit()
}
