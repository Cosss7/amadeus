package protocol

import "fmt"

type PrepareWorkspace struct {
	CommandID   string `json:"commandId"`
	NodeID      string `json:"nodeId"`
	ProjectID   string `json:"projectId"`
	WorkspaceID string `json:"workspaceId"`
	Repository  string `json:"repository"`
}

func (m PrepareWorkspace) Validate() error {
	return required("commandId", m.CommandID, "nodeId", m.NodeID, "projectId", m.ProjectID, "workspaceId", m.WorkspaceID, "repository", m.Repository)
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
	Failure      *Failure `json:"failure,omitempty"`
}

func (m WorkspacePrepared) Validate() error {
	if err := (PrepareWorkspace{CommandID: m.CommandID, NodeID: m.NodeID, ProjectID: m.ProjectID, WorkspaceID: m.WorkspaceID, Repository: m.Repository}).Validate(); err != nil {
		return err
	}
	switch m.State {
	case "ready":
		if m.Failure != nil {
			return fmt.Errorf("ready workspace cannot contain a failure")
		}
		return required("cwd", m.Cwd, "baseRevision", m.BaseRevision)
	case "failed":
		if m.Cwd != "" || m.BaseRevision != "" {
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
