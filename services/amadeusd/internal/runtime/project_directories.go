package runtime

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/workspace"
)

type projectCommand struct {
	Request     p.PrepareProject   `json:"request"`
	Fingerprint string             `json:"fingerprint"`
	MessageID   string             `json:"messageId"`
	Directory   string             `json:"directory,omitempty"`
	CloneStage  string             `json:"cloneStage,omitempty"`
	Result      *p.ProjectPrepared `json:"result,omitempty"`
}

type projectDirectory struct {
	projectID, directory, clonedFrom string
	git, defaultDirectory            bool
}

func (r *Runtime) prepareProjectCommand(request p.PrepareProject) error {
	if request.NodeID != r.config.NodeID {
		return fmt.Errorf("project preparation targets another node")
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
		if command.Fingerprint != string(fingerprint) {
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
		command = projectCommand{Request: request, Fingerprint: string(fingerprint), MessageID: "project-" + newID()}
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
	// A single local allocator prevents two projects from claiming the same
	// directory even when their commands arrive together.
	r.projectPreparation.Lock()
	defer r.projectPreparation.Unlock()
	r.mu.Lock()
	roots := r.config.Roots
	configured := r.config.Projects
	r.mu.Unlock()
	ready, err := r.prepareProjectDirectory(&command, roots, configured)
	if r.ctx.Err() != nil {
		return
	}
	result := p.ProjectPrepared{CommandID: command.Request.CommandID, NodeID: command.Request.NodeID, ProjectID: command.Request.ProjectID, State: "ready"}
	if err != nil {
		result.State = "failed"
		result.Failure = &p.Failure{Code: "project_directory_unavailable", Message: workspace.UserMessage(err)}
		log.Printf("project directory preparation %s failed: %v", command.Request.CommandID, err)
	} else {
		result.Directory, result.Git = command.Directory, ready
	}
	command.Result = &result
	if err := r.journal.putProjectCommand(command); err != nil {
		log.Printf("persist project directory preparation: %v", err)
		return
	}
	if command.CloneStage != "" {
		if err := workspace.CleanupClone(command.Directory, command.CloneStage); err != nil {
			log.Printf("clean project clone staging %s: %v", command.Request.CommandID, err)
		}
	}
	r.notify()
}

func (r *Runtime) prepareProjectDirectory(command *projectCommand, roots []string, configured []p.ProjectAuthorization) (bool, error) {
	if err := r.ctx.Err(); err != nil {
		return false, err
	}
	request := command.Request
	directories, err := r.journal.projectDirectories("")
	if err != nil {
		return false, err
	}
	pending, err := r.journal.projectCommands(true)
	if err != nil {
		return false, err
	}
	for _, other := range pending {
		if other.Request.CommandID != request.CommandID && other.Directory != "" {
			directories = append(directories, projectDirectory{projectID: other.Request.ProjectID, directory: other.Directory})
		}
	}
	for _, project := range configured {
		directories = append(directories, projectDirectory{projectID: project.ID, directory: project.Repository})
	}
	directory := command.Directory
	if directory == "" {
		directory = request.Directory
		if directory == "" {
			directory = defaultProjectDirectory(roots[0], request.ProjectID, request.ProjectName, directories)
		}
	}
	directory, root, err := workspace.ProjectPath(roots, directory)
	if err != nil {
		return false, err
	}
	if command.Directory != "" && filepath.Clean(command.Directory) != directory {
		return false, &workspace.PreparationError{Message: "已准备的项目目录路径发生变化，请核对原目录后重试"}
	}
	clone := request.RemoteURL != "" && !request.UseLocal
	for _, existing := range directories {
		if !workspace.SameDirectory(directory, existing.directory) {
			continue
		}
		if existing.projectID != request.ProjectID {
			return false, &workspace.PreparationError{Message: "此目录已经绑定到节点上的另一个项目，请更换目录"}
		}
		if clone && existing.git && existing.clonedFrom == request.RemoteURL {
			clone = false
		}
	}
	if command.Directory == "" {
		command.Directory = directory
		if err := r.journal.putProjectCommand(*command); err != nil {
			return false, err
		}
	}
	git := workspace.Git(r.config.GitBin)
	if !clone {
		return git.ProjectDirectory(r.ctx, root, directory, request.UseLocal || request.RemoteURL != "", request.RemoteURL != "")
	}
	if command.CloneStage == "" {
		command.CloneStage = workspace.CloneStage(directory, newID())
		if err := r.journal.putProjectCommand(*command); err != nil {
			return false, err
		}
	}
	if err := git.CloneProject(r.ctx, root, directory, request.RemoteURL, command.CloneStage); err != nil {
		return false, err
	}
	return true, nil
}

func defaultProjectDirectory(root, projectID, projectName string, reserved []projectDirectory) string {
	for _, directory := range reserved {
		if directory.projectID == projectID && directory.defaultDirectory {
			return directory.directory
		}
	}
	name := workspace.DefaultProjectName(projectName)
	key := workspace.Key(projectID, "")[:10]
	for index := 0; ; index++ {
		var candidate string
		switch index {
		case 0:
			candidate = filepath.Join(root, name)
		case 1:
			candidate = filepath.Join(root, name+"-"+key)
		default:
			candidate = filepath.Join(root, fmt.Sprintf("%s-%s-%d", name, key, index))
		}
		_, err := os.Lstat(candidate)
		if !os.IsNotExist(err) {
			if err != nil {
				return candidate // Let path preparation report the actionable error.
			}
			continue
		}
		for _, directory := range reserved {
			if workspace.SameDirectory(candidate, directory.directory) {
				candidate = ""
				break
			}
		}
		if candidate != "" {
			return candidate
		}
	}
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

func (j *journal) projectCommands(onlyPending bool) ([]projectCommand, error) {
	query := "select body from project_directory_command"
	if onlyPending {
		query += " where completed=0"
	}
	rows, err := j.db.Query(query)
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
	query := "select project_id, path, git, default_directory, cloned_from from runtime_project_directory"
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
		if err := rows.Scan(&dir.projectID, &dir.directory, &dir.git, &dir.defaultDirectory, &dir.clonedFrom); err != nil {
			return nil, err
		}
		directories = append(directories, dir)
	}
	return directories, rows.Err()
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
		var clonedFrom string
		if !command.Request.UseLocal {
			clonedFrom = command.Request.RemoteURL
		}
		if _, err := tx.Exec(`insert into runtime_project_directory(path, project_id, git, default_directory, cloned_from) values(?,?,?,?,?)
on conflict(path) do update set git=excluded.git, default_directory=max(default_directory,excluded.default_directory),
cloned_from=case when excluded.git=0 or excluded.cloned_from<>'' then excluded.cloned_from else cloned_from end
where project_id=excluded.project_id`, command.Result.Directory, command.Request.ProjectID,
			command.Result.Git, command.Request.Directory == "", clonedFrom); err != nil {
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
