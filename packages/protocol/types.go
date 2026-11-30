// Package protocol defines the versioned execution messages exchanged within amadeusd.
package protocol

import (
	"encoding/json"
	"fmt"
	"strings"
)

const Version = 9

// WorkspaceRequest selects a durable task workspace on the authorized repository.
type WorkspaceRequest struct {
	ID string `json:"id"`
}

type DeliveryArtifact struct {
	Name      string `json:"name"`
	MediaType string `json:"mediaType"`
	Data      []byte `json:"data"`
}

// Delivery is an amadeusd-observed immutable snapshot, separate from model output.
type Delivery struct {
	WorkspaceID  string             `json:"workspaceId"`
	Repository   string             `json:"repository"`
	Cwd          string             `json:"cwd"`
	BaseRevision string             `json:"baseRevision,omitempty"`
	NonGit       bool               `json:"nonGit,omitempty"`
	Diff         string             `json:"diff"`
	Artifacts    []DeliveryArtifact `json:"artifacts"`
	Diagnostic   string             `json:"diagnostic,omitempty"`
}

const MaxDeliveryBytes = 2 << 20

func (d Delivery) Validate() error {
	if err := required("workspaceId", d.WorkspaceID, "repository", d.Repository, "cwd", d.Cwd); err != nil {
		return err
	}
	if d.NonGit {
		if d.BaseRevision != "" || d.Diff != "" {
			return fmt.Errorf("non-Git delivery cannot claim a revision or diff")
		}
	} else if err := required("baseRevision", d.BaseRevision); err != nil {
		return err
	}
	total := len(d.Diff)
	seen := map[string]bool{}
	for _, a := range d.Artifacts {
		if a.Name == "" || len(a.Name) > 128 || strings.ContainsAny(a.Name, "/\\\x00\n\r") || a.Name == "." || a.Name == ".." || seen[a.Name] {
			return fmt.Errorf("invalid or duplicate delivery artifact name")
		}
		seen[a.Name] = true
		if a.MediaType != "text/plain" && a.MediaType != "image/png" && a.MediaType != "image/jpeg" {
			return fmt.Errorf("unsupported delivery media type")
		}
		total += len(a.Data)
	}
	if total > MaxDeliveryBytes {
		return fmt.Errorf("delivery exceeds 2 MiB")
	}
	return nil
}

type InterruptMode string

const (
	InterruptNone    InterruptMode = "none"
	InterruptTurn    InterruptMode = "turn"
	InterruptProcess InterruptMode = "process"
)

type Capabilities struct {
	Resume    bool          `json:"resume"`
	Interrupt InterruptMode `json:"interrupt"`
	Respond   bool          `json:"respond"`
}

func (c Capabilities) Validate() error {
	if c.Interrupt != InterruptNone && c.Interrupt != InterruptTurn && c.Interrupt != InterruptProcess {
		return fmt.Errorf("invalid interrupt mode %q", c.Interrupt)
	}
	return nil
}

// Narrows forbids a live session from advertising more than its driver declared.
func (c Capabilities) Narrows(parent Capabilities) bool {
	return (!c.Resume || parent.Resume) && (!c.Respond || parent.Respond) &&
		(c.Interrupt == InterruptNone || c.Interrupt == parent.Interrupt)
}

type Execution struct {
	ProjectID  string `json:"projectId"`
	RunID      string `json:"runId"`
	AgentID    string `json:"agentId"` // Identity of the agent performing this execution.
	SessionID  string `json:"sessionId"`
	ActivityID string `json:"activityId"`
}

func (e Execution) Validate() error {
	return required("projectId", e.ProjectID, "runId", e.RunID, "agentId", e.AgentID,
		"sessionId", e.SessionID, "activityId", e.ActivityID)
}

type SessionHandle struct {
	EngineID  string         `json:"engineId"`
	SessionID string         `json:"sessionId"`
	NativeID  string         `json:"nativeId"`
	Binding   SessionBinding `json:"metadata,omitzero"`
}

// SessionBinding identifies the environment that owns the native history.
type SessionBinding struct {
	Cwd  string `json:"cwd,omitempty"`
	Home string `json:"home,omitempty"`
	Role string `json:"role,omitempty"`
}

func (b *SessionBinding) UnmarshalJSON(data []byte) error {
	// Persisted handles can include the former dsh resume hint. Resume is
	// determined by probing the active engine.
	type fields SessionBinding
	return json.Unmarshal(data, (*fields)(b))
}

func (h SessionHandle) Validate() error {
	return required("engineId", h.EngineID, "sessionId", h.SessionID, "nativeId", h.NativeID)
}

type SessionConfig struct {
	EngineID     string                     `json:"engineId"`
	Role         string                     `json:"role,omitempty"`
	Cwd          string                     `json:"cwd"`
	Model        string                     `json:"model,omitempty"`
	SystemPrompt string                     `json:"systemPrompt,omitempty"`
	Options      map[string]json.RawMessage `json:"options,omitempty"`
}

func (c SessionConfig) Validate() error {
	if err := required("engineId", c.EngineID, "cwd", c.Cwd); err != nil {
		return err
	}
	if c.Role != "" && c.Role != "router" {
		return fmt.Errorf("invalid execution role %q", c.Role)
	}
	for key, value := range c.Options {
		if strings.TrimSpace(key) == "" || !json.Valid(value) {
			return fmt.Errorf("invalid engine option %q", key)
		}
	}
	return nil
}

type Failure struct {
	Code        string `json:"code"`
	Message     string `json:"message"`
	UserMessage string `json:"userMessage,omitempty"`
}

func (f Failure) Validate() error { return required("code", f.Code, "message", f.Message) }

type ExecutionPhase string

const (
	PhasePrepare ExecutionPhase = "prepare"
	PhaseSubmit  ExecutionPhase = "submit"
	PhaseObserve ExecutionPhase = "observe"
	PhaseCleanup ExecutionPhase = "cleanup"
	PhaseStop    ExecutionPhase = "stop"
)

func (p ExecutionPhase) valid() bool {
	switch p {
	case PhasePrepare, PhaseSubmit, PhaseObserve, PhaseCleanup, PhaseStop:
		return true
	}
	return false
}

type Admission string

const (
	Admitted Admission = "admitted"
	Accepted Admission = "accepted"
	Rejected Admission = "rejected"
	Unknown  Admission = "unknown"
)

type ExitStatus string

const (
	ExitLive          ExitStatus = "live"
	ExitUnproven      ExitStatus = "unproven"
	ExitExited        ExitStatus = "exited"
	ExitNotApplicable ExitStatus = "not_applicable"
)

type StopEvidence struct {
	Mode            InterruptMode `json:"mode"`
	Requested       bool          `json:"requested"`
	ActivityStopped bool          `json:"activityStopped"`
	SessionUsable   bool          `json:"sessionUsable"`
	Root            ExitStatus    `json:"root"`
	Workload        ExitStatus    `json:"workload"`
	Detail          string        `json:"detail,omitempty"`
}

func (s StopEvidence) Validate() error {
	if err := (Capabilities{Interrupt: s.Mode}).Validate(); err != nil {
		return err
	}
	for _, status := range []ExitStatus{s.Root, s.Workload} {
		if status != ExitLive && status != ExitUnproven && status != ExitExited && status != ExitNotApplicable {
			return fmt.Errorf("invalid exit status %q", status)
		}
	}
	if s.Mode == InterruptProcess && s.SessionUsable {
		return fmt.Errorf("process termination cannot preserve a live session")
	}
	return nil
}

// ConfirmsStop concerns the target activity and its workload, not just a signal.
func (s StopEvidence) ConfirmsStop() bool {
	return s.Validate() == nil && s.ActivityStopped && exitSettled(s.Workload) &&
		(s.Mode != InterruptProcess || exitSettled(s.Root))
}

// ConfirmsRelease applies the resource release requirement to an activity stop.
// Releasing a workspace requires the native instance to be released as well.
func (s *StopEvidence) ConfirmsRelease(requireInstanceRelease bool) bool {
	return s != nil && s.ConfirmsStop() && (!requireInstanceRelease || !s.SessionUsable && exitSettled(s.Root))
}

func exitSettled(status ExitStatus) bool { return status == ExitExited || status == ExitNotApplicable }

type Usage struct {
	InputTokens  int64 `json:"inputTokens"`
	OutputTokens int64 `json:"outputTokens"`
}

func (u Usage) Validate() error {
	if u.InputTokens < 0 || u.OutputTokens < 0 {
		return fmt.Errorf("token usage cannot be negative")
	}
	return nil
}

type TerminalState string

const (
	Completed TerminalState = "completed"
	Failed    TerminalState = "failed"
	Cancelled TerminalState = "cancelled"
)

func (s TerminalState) valid() bool { return s == Completed || s == Failed || s == Cancelled }

func required(pairs ...string) error {
	for i := 0; i < len(pairs); i += 2 {
		if strings.TrimSpace(pairs[i+1]) == "" {
			return fmt.Errorf("%s is required", pairs[i])
		}
	}
	return nil
}
