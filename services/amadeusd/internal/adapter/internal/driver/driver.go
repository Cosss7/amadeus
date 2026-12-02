// Package driver defines the contract between the agent adapter and built-in drivers.
package driver

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/Cosss7/amadeus/packages/protocol"
)

var (
	ErrUnsupported    = errors.New("driver capability is unsupported")
	ErrUnavailable    = errors.New("driver is unavailable")
	ErrResumeRejected = errors.New("native session resume was rejected")
	ErrClosed         = errors.New("execution is closed")
	ErrConflict       = errors.New("command or session identity conflict")
	ErrStaleActivity  = errors.New("activity does not belong to the current execution")
	ErrUncertain      = errors.New("execution or resource cleanup is unproven")
)

type Definition struct {
	ID           string
	Capabilities protocol.Capabilities
}

// LaunchContext supplies the directories for resolving deployment and environment
// paths and controls automatic discovery of driver commands.
type LaunchContext struct {
	WorkingDir       string
	FileDir          string
	DisableDiscovery bool
}

type Probe struct {
	Available    bool
	Version      string
	Diagnostic   string
	Capabilities protocol.Capabilities
}

type OpenOptions struct {
	SessionID string
	Config    protocol.SessionConfig
	// ToolEnvironment is supplied by the executor, never registration config.
	ToolEnvironment map[string]string
	// CallThreadTool invokes a collaboration tool under the current Router activity's identity.
	CallThreadTool func(context.Context, protocol.ThreadToolInput) (any, error)
}

func (o OpenOptions) Validate() error {
	if o.SessionID == "" {
		return fmt.Errorf("sessionId is required")
	}
	return o.Config.Validate()
}

// A Driver is a reusable client/factory; Create returns isolated session state.
type Driver interface {
	Definition() Definition
	// Probe checks local launch prerequisites and configuration without contacting model providers.
	Probe(context.Context, protocol.SessionConfig) (Probe, error)
	Create(context.Context, OpenOptions) (Session, error)
}

type Resumer interface {
	Resume(context.Context, protocol.SessionHandle, OpenOptions) (Session, error)
}

type SessionInfo struct {
	Uncertain    bool
	SessionID    string
	InstanceID   string
	Handle       *protocol.SessionHandle
	Capabilities protocol.Capabilities
}

type Session interface {
	Info() SessionInfo
	// A rejection receipt or BeforeSubmit error proves the current input was not
	// accepted. Other errors leave acceptance to be established by later facts.
	Submit(context.Context, protocol.Input) (protocol.Receipt, error)
	Updates() <-chan Update
	Close(context.Context) (protocol.StopEvidence, error)
}

// UnsubmittedError records a failure before this call could submit input.
type UnsubmittedError struct{ cause error }

func (e *UnsubmittedError) Error() string { return e.cause.Error() }
func (e *UnsubmittedError) Unwrap() error { return e.cause }

func BeforeSubmit(cause error) error { return &UnsubmittedError{cause: cause} }

type Interrupter interface {
	Interrupt(context.Context, string) (protocol.StopEvidence, error)
}

type Responder interface {
	Respond(context.Context, string, json.RawMessage) error
}

// ToolEnvironmentUpdater replaces the next activity's local tool identity on an
// idle instance. Implementations must keep earlier activity identities isolated.
type ToolEnvironmentUpdater interface {
	SetToolEnvironment(map[string]string) error
}

// Update carries one progress fact or terminal result, never a business mutation.
type Update struct {
	Event   *protocol.Event
	Result  *protocol.Result
	Issue   *protocol.ExecutionIssue
	Receipt *protocol.Receipt
}

func (u Update) Validate() error {
	_, err := u.Message()
	return err
}

func (u Update) Message() (protocol.Message, error) {
	var message protocol.Message
	var count int
	if u.Event != nil {
		message = u.Event
		count++
	}
	if u.Result != nil {
		message = u.Result
		count++
	}
	if u.Issue != nil {
		message = u.Issue
		count++
	}
	if u.Receipt != nil {
		if u.Receipt.Admission != protocol.Accepted {
			return nil, fmt.Errorf("a late input receipt must confirm acceptance")
		}
		message = u.Receipt
		count++
	}
	if count != 1 {
		return nil, fmt.Errorf("update requires exactly one fact")
	}
	return message, message.Validate()
}
