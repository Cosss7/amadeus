package protocol

import "fmt"

type PrepareProject struct {
	CommandID   string `json:"commandId"`
	NodeID      string `json:"nodeId"`
	ProjectID   string `json:"projectId"`
	ProjectName string `json:"projectName"`
	Directory   string `json:"directory,omitempty"`
	RemoteURL   string `json:"remoteUrl,omitempty"`
	UseLocal    bool   `json:"useLocal,omitempty"`
}

func (m PrepareProject) Validate() error {
	if err := required("commandId", m.CommandID, "nodeId", m.NodeID, "projectId", m.ProjectID, "projectName", m.ProjectName); err != nil {
		return err
	}
	if m.UseLocal {
		return required("directory", m.Directory)
	}
	return nil
}

type ProjectPrepared struct {
	CommandID string   `json:"commandId"`
	NodeID    string   `json:"nodeId"`
	ProjectID string   `json:"projectId"`
	State     string   `json:"state"`
	Directory string   `json:"directory,omitempty"`
	Git       bool     `json:"git,omitempty"`
	Failure   *Failure `json:"failure,omitempty"`
}

func (m ProjectPrepared) Validate() error {
	if err := required("commandId", m.CommandID, "nodeId", m.NodeID, "projectId", m.ProjectID); err != nil {
		return err
	}
	switch m.State {
	case "ready":
		if m.Failure != nil {
			return fmt.Errorf("ready project cannot contain a failure")
		}
		return required("directory", m.Directory)
	case "failed":
		if m.Directory != "" || m.Git || m.Failure == nil {
			return fmt.Errorf("failed project requires a failure and cannot claim a directory")
		}
		return m.Failure.Validate()
	default:
		return fmt.Errorf("invalid project directory state %q", m.State)
	}
}

type PrepareWorkspace struct {
	CommandID   string `json:"commandId"`
	NodeID      string `json:"nodeId"`
	ProjectID   string `json:"projectId"`
	WorkspaceID string `json:"workspaceId"`
	ThreadID    string `json:"threadId"`
	Repository  string `json:"repository"`
}

func (m PrepareWorkspace) Validate() error {
	return required("commandId", m.CommandID, "nodeId", m.NodeID, "projectId", m.ProjectID, "workspaceId", m.WorkspaceID, "threadId", m.ThreadID, "repository", m.Repository)
}

type WorkspacePrepared struct {
	CommandID    string   `json:"commandId"`
	NodeID       string   `json:"nodeId"`
	ProjectID    string   `json:"projectId"`
	WorkspaceID  string   `json:"workspaceId"`
	Repository   string   `json:"repository"`
	State        string   `json:"state"`
	Cwd          string   `json:"cwd,omitempty"`
	BaseRevision string   `json:"baseRevision,omitempty"`
	NonGit       bool     `json:"nonGit,omitempty"`
	Failure      *Failure `json:"failure,omitempty"`
}

func (m WorkspacePrepared) Validate() error {
	if err := required("commandId", m.CommandID, "nodeId", m.NodeID, "projectId", m.ProjectID, "workspaceId", m.WorkspaceID, "repository", m.Repository); err != nil {
		return err
	}
	switch m.State {
	case "ready":
		if m.Failure != nil {
			return fmt.Errorf("ready workspace cannot contain a failure")
		}
		if m.NonGit && m.BaseRevision != "" {
			return fmt.Errorf("non-Git workspace cannot claim a base revision")
		}
		if m.NonGit {
			return required("cwd", m.Cwd)
		}
		return required("cwd", m.Cwd, "baseRevision", m.BaseRevision)
	case "failed":
		if m.Cwd != "" || m.BaseRevision != "" || m.NonGit {
			return fmt.Errorf("failed workspace cannot claim prepared paths or revision")
		}
		if m.Failure == nil {
			return fmt.Errorf("failed workspace requires a failure")
		}
		return m.Failure.Validate()
	default:
		return fmt.Errorf("invalid workspace state %q", m.State)
	}
}
