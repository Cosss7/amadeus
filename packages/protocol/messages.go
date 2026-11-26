package protocol

import (
	"encoding/json"
	"fmt"
	"reflect"
	"time"
)

type Register struct {
	NodeID        string               `json:"nodeId"`
	Name          string               `json:"name"`
	Version       string               `json:"version"`
	MaxConcurrent int                  `json:"maxConcurrent"`
	Engines       []EngineRegistration `json:"engines"`
}

type EngineRegistration struct {
	ID           string       `json:"id"`
	Version      string       `json:"version,omitempty"`
	Capabilities Capabilities `json:"capabilities"`
	Available    bool         `json:"available"`
	Diagnostic   string       `json:"diagnostic,omitempty"`
}

func (m Register) Validate() error {
	if err := required("nodeId", m.NodeID, "name", m.Name, "version", m.Version); err != nil {
		return err
	}
	if m.MaxConcurrent <= 0 {
		return fmt.Errorf("maxConcurrent must be positive")
	}
	engines := map[string]bool{}
	for _, engine := range m.Engines {
		if err := required("engine.id", engine.ID); err != nil {
			return err
		}
		if engines[engine.ID] {
			return fmt.Errorf("duplicate engine %q", engine.ID)
		}
		if err := engine.Capabilities.Validate(); err != nil {
			return err
		}
		engines[engine.ID] = true
	}
	return nil
}

type Dispatch struct {
	CommandID string            `json:"commandId"`
	Execution Execution         `json:"execution"`
	Config    SessionConfig     `json:"config"`
	Input     string            `json:"input"`
	Resume    *SessionHandle    `json:"resume,omitempty"`
	Workspace *WorkspaceRequest `json:"workspace,omitempty"`
}

func (m Dispatch) Validate() error {
	if m.Workspace != nil {
		if m.Config.Role == "router" {
			return fmt.Errorf("Router execution cannot use a Thread workspace")
		}
		if err := required("workspace.id", m.Workspace.ID); err != nil {
			return err
		}
	}
	if err := required("commandId", m.CommandID, "input", m.Input); err != nil {
		return err
	}
	if err := m.Execution.Validate(); err != nil {
		return err
	}
	if err := m.Config.Validate(); err != nil {
		return err
	}
	if m.Resume != nil {
		if err := m.Resume.Validate(); err != nil {
			return err
		}
		if m.Resume.SessionID != m.Execution.SessionID || m.Resume.EngineID != m.Config.EngineID {
			return fmt.Errorf("resume handle does not match dispatch")
		}
	}
	return nil
}

type Input struct {
	CommandID  string    `json:"commandId"`
	Execution  Execution `json:"execution"`
	InstanceID string    `json:"instanceId"`
	Text       string    `json:"text"`
}

func (m Input) Validate() error {
	if err := required("commandId", m.CommandID, "instanceId", m.InstanceID, "text", m.Text); err != nil {
		return err
	}
	return m.Execution.Validate()
}

type Cancel struct {
	CommandID  string    `json:"commandId"`
	Execution  Execution `json:"execution"`
	InstanceID string    `json:"instanceId,omitempty"`
	Reason     string    `json:"reason"`
}

func (m Cancel) Validate() error {
	if err := required("commandId", m.CommandID, "reason", m.Reason); err != nil {
		return err
	}
	return m.Execution.Validate()
}

type Receipt struct {
	CommandID         string         `json:"commandId"`
	Execution         Execution      `json:"execution"`
	InstanceID        string         `json:"instanceId,omitempty"`
	NodeAdmitted      bool           `json:"nodeAdmitted,omitempty"`
	Admission         Admission      `json:"admission"`
	Phase             ExecutionPhase `json:"phase,omitempty"`
	Failure           *Failure       `json:"failure,omitempty"`
	Stop              *StopEvidence  `json:"stop,omitempty"`
	Handle            *SessionHandle `json:"handle,omitempty"`
	SessionNotCreated bool           `json:"sessionNotCreated,omitempty"`
	NativeMessageID   string         `json:"nativeMessageId,omitempty"`
	Retryable         bool           `json:"retryable,omitempty"`
}

func (m Receipt) Validate() error {
	if err := required("commandId", m.CommandID); err != nil {
		return err
	}
	if err := m.Execution.Validate(); err != nil {
		return err
	}
	switch m.Admission {
	case Admitted:
	case Accepted:
		if err := required("instanceId", m.InstanceID); err != nil {
			return err
		}
	case Rejected, Unknown:
		if m.Failure == nil {
			return fmt.Errorf("%s requires a reason", m.Admission)
		}
	default:
		return fmt.Errorf("invalid admission %q", m.Admission)
	}
	if m.Failure != nil {
		if err := m.Failure.Validate(); err != nil {
			return err
		}
	}
	if m.Phase != "" && (!m.Phase.valid() || m.Failure == nil) {
		return fmt.Errorf("receipt phase requires a valid failure")
	}
	if m.NativeMessageID != "" && m.Admission != Accepted {
		return fmt.Errorf("native message identity requires accepted input")
	}
	if m.SessionNotCreated && (m.Admission != Rejected || m.Handle != nil) {
		return fmt.Errorf("session not created requires rejected input without a native handle")
	}
	if m.Retryable && (m.Admission != Rejected || !m.Stop.ConfirmsRelease(true)) {
		return fmt.Errorf("retryable input requires a rejection and released resources")
	}
	if m.Stop != nil {
		if err := m.Stop.Validate(); err != nil {
			return err
		}
	}
	if m.Handle != nil {
		if err := m.Handle.Validate(); err != nil {
			return err
		}
		if m.Handle.SessionID != m.Execution.SessionID {
			return fmt.Errorf("receipt handle does not match its logical session")
		}
	}
	return nil
}

// ExecutionIssue describes an observation or cleanup failure. It has its own
// identity and does not amend the input receipt or the engine's event sequence.
type ExecutionIssue struct {
	CommandID  string         `json:"commandId"`
	Execution  Execution      `json:"execution"`
	InstanceID string         `json:"instanceId,omitempty"`
	Phase      ExecutionPhase `json:"phase"`
	Failure    Failure        `json:"failure"`
	Stop       *StopEvidence  `json:"stop,omitempty"`
}

func (m ExecutionIssue) Validate() error {
	if err := required("commandId", m.CommandID); err != nil {
		return err
	}
	if err := m.Execution.Validate(); err != nil {
		return err
	}
	if m.Phase != PhaseObserve && m.Phase != PhaseCleanup {
		return fmt.Errorf("unsupported execution issue phase %q", m.Phase)
	}
	if m.Stop != nil {
		if m.InstanceID == "" {
			return fmt.Errorf("execution issue stop requires an instanceId")
		}
		if err := m.Stop.Validate(); err != nil {
			return err
		}
	}
	return m.Failure.Validate()
}

type EventKind string

const (
	SessionOpened      EventKind = "session.opened"
	ActivityStarted    EventKind = "activity.started"
	MessageText        EventKind = "message"
	ToolCall           EventKind = "tool.call"
	ToolResult         EventKind = "tool.result"
	UsageReported      EventKind = "usage"
	InteractionRequest EventKind = "interaction.request"
	StopReported       EventKind = "stop"
)

type Tool struct {
	CallID  string          `json:"callId"`
	Name    string          `json:"name,omitempty"`
	Input   json.RawMessage `json:"input,omitempty"`
	Output  string          `json:"output,omitempty"`
	IsError bool            `json:"isError,omitempty"`
}

type Interaction struct {
	RequestID string `json:"requestId"`
	Kind      string `json:"kind"`
	Prompt    string `json:"prompt"`
}

type Event struct {
	Execution   Execution      `json:"execution"`
	InstanceID  string         `json:"instanceId"`
	CommandID   string         `json:"commandId"`
	Seq         uint64         `json:"seq"`
	OccurredAt  time.Time      `json:"occurredAt"`
	Kind        EventKind      `json:"kind"`
	Text        string         `json:"text,omitempty"`
	Tool        *Tool          `json:"tool,omitempty"`
	Usage       *Usage         `json:"usage,omitempty"`
	Handle      *SessionHandle `json:"handle,omitempty"`
	Interaction *Interaction   `json:"interaction,omitempty"`
	Stop        *StopEvidence  `json:"stop,omitempty"`
}

func (m Event) Validate() error {
	if err := validateFact(m.Execution, m.InstanceID, m.CommandID, m.Seq, m.OccurredAt); err != nil {
		return err
	}
	count := 0
	for _, present := range []bool{m.Text != "", m.Tool != nil, m.Usage != nil, m.Handle != nil, m.Interaction != nil, m.Stop != nil} {
		if present {
			count++
		}
	}
	if m.Kind == ActivityStarted && count == 0 {
		return nil
	}
	if m.Kind == SessionOpened && count == 0 {
		return nil // Engines without durable history need not invent a native ID.
	}
	if count != 1 {
		return fmt.Errorf("event %q requires exactly its own payload", m.Kind)
	}
	switch m.Kind {
	case SessionOpened:
		if m.Handle != nil && m.Handle.SessionID == m.Execution.SessionID {
			return m.Handle.Validate()
		}
	case MessageText:
		if m.Text != "" {
			return nil
		}
	case ToolCall, ToolResult:
		if m.Tool != nil {
			if err := required("callId", m.Tool.CallID); err != nil {
				return err
			}
			if m.Kind == ToolCall {
				if err := required("tool.name", m.Tool.Name); err != nil {
					return err
				}
			}
			if len(m.Tool.Input) != 0 && !json.Valid(m.Tool.Input) {
				return fmt.Errorf("tool input must be JSON")
			}
			return nil
		}
	case UsageReported:
		if m.Usage != nil {
			return m.Usage.Validate()
		}
	case InteractionRequest:
		if m.Interaction != nil && (m.Interaction.Kind == "approval" || m.Interaction.Kind == "question") {
			return required("requestId", m.Interaction.RequestID, "prompt", m.Interaction.Prompt)
		}
	case StopReported:
		if m.Stop != nil {
			return m.Stop.Validate()
		}
	}
	return fmt.Errorf("invalid payload for event kind %q", m.Kind)
}

type Result struct {
	SessionNotCreated bool           `json:"sessionNotCreated,omitempty"`
	Execution         Execution      `json:"execution"`
	InstanceID        string         `json:"instanceId"`
	CommandID         string         `json:"commandId"`
	Seq               uint64         `json:"seq"`
	OccurredAt        time.Time      `json:"occurredAt"`
	State             TerminalState  `json:"state"`
	Output            string         `json:"output,omitempty"`
	Failure           *Failure       `json:"failure,omitempty"`
	Usage             *Usage         `json:"usage,omitempty"`
	Handle            *SessionHandle `json:"handle,omitempty"`
	Stop              *StopEvidence  `json:"stop,omitempty"`
	Delivery          *Delivery      `json:"delivery,omitempty"`
}

func (m Result) Validate() error {
	if m.SessionNotCreated && (m.State != Cancelled || m.Handle != nil || m.Output != "" || m.Stop == nil || !m.Stop.ConfirmsStop() || m.Stop.Mode != InterruptNone || m.Stop.SessionUsable || m.Stop.Root != ExitNotApplicable || m.Stop.Workload != ExitNotApplicable) {
		return fmt.Errorf("sessionNotCreated requires a cancelled result without native handle or output and a complete pre-construction stop proof")
	}
	if m.Delivery != nil {
		if err := m.Delivery.Validate(); err != nil {
			return err
		}
		if m.Delivery.Diagnostic == "" && (m.Stop == nil || !m.Stop.ConfirmsStop()) {
			return fmt.Errorf("complete delivery requires confirmed activity and workload stop")
		}
	}
	if err := validateFact(m.Execution, m.InstanceID, m.CommandID, m.Seq, m.OccurredAt); err != nil {
		return err
	}
	if !m.State.valid() {
		return fmt.Errorf("invalid terminal state %q", m.State)
	}
	if m.State == Failed && m.Failure == nil {
		return fmt.Errorf("failed result requires a reason")
	}
	if m.State == Completed && m.Failure != nil {
		return fmt.Errorf("completed result cannot carry execution failure")
	}
	if m.Failure != nil {
		if err := m.Failure.Validate(); err != nil {
			return err
		}
	}
	if m.Usage != nil {
		if err := m.Usage.Validate(); err != nil {
			return err
		}
	}
	if m.Handle != nil {
		if err := m.Handle.Validate(); err != nil {
			return err
		}
		if m.Handle.SessionID != m.Execution.SessionID {
			return fmt.Errorf("result handle refers to another session")
		}
	}
	if m.Stop != nil {
		if err := m.Stop.Validate(); err != nil {
			return err
		}
	}
	if m.State == Cancelled && (m.Stop == nil || !m.Stop.ConfirmsStop()) {
		return fmt.Errorf("cancelled result requires confirmed activity and workload stop")
	}
	return nil
}

type Observation struct {
	Execution  Execution
	InstanceID string
	LastSeq    uint64
	State      string
	Result     *Result
	Handle     *SessionHandle
}

func (m Observation) Validate() error {
	if err := m.Execution.Validate(); err != nil {
		return err
	}
	if (m.LastSeq != 0 || m.State == "running") && m.InstanceID == "" {
		return fmt.Errorf("observation requires an instanceId")
	}
	if m.Handle != nil {
		if err := m.Handle.Validate(); err != nil {
			return err
		}
		if m.Handle.SessionID != m.Execution.SessionID {
			return fmt.Errorf("observed handle does not match its logical session")
		}
	}
	result := m.Result
	if result == nil {
		switch m.State {
		case "unknown", "queued", "accepted", "running":
			return nil
		default:
			return fmt.Errorf("terminal observation requires its result")
		}
	}
	if err := result.Validate(); err != nil {
		return err
	}
	if m.Handle != nil && result.Handle != nil && !reflect.DeepEqual(m.Handle, result.Handle) {
		return fmt.Errorf("observed handle does not match its terminal result")
	}
	if result.Execution != m.Execution || result.InstanceID != m.InstanceID || string(result.State) != m.State || result.Seq != m.LastSeq {
		return fmt.Errorf("observed result does not match observation")
	}
	return nil
}

func validateFact(execution Execution, instanceID, commandID string, seq uint64, at time.Time) error {
	if err := execution.Validate(); err != nil {
		return err
	}
	if err := required("instanceId", instanceID, "commandId", commandID); err != nil {
		return err
	}
	if seq == 0 || at.IsZero() {
		return fmt.Errorf("execution fact requires positive seq and occurredAt")
	}
	return nil
}
