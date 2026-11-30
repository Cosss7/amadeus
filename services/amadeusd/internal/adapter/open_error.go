package adapter

import (
	"errors"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

// OpenError preserves what is known about resources created before a factory
// failed. A missing or unconfirmed Stop never proves that capacity is free.
type OpenError struct {
	Cause              error
	Stop               *p.StopEvidence
	Handle             *p.SessionHandle
	InstanceID         string
	BeforeConstruction bool
	// When cleanup remains unproven, the executor can stop this exact instance again.
	Session *AgentSession
}

func (e *OpenError) Error() string { return e.Cause.Error() }
func (e *OpenError) Unwrap() error { return e.Cause }

// BeforeOpen records a failure before this factory created a native instance. It does
// not remove or replace any previously bound native history.
func BeforeOpen(cause error) error {
	return &OpenError{Cause: cause, Stop: &p.StopEvidence{Mode: p.InterruptNone, ActivityStopped: true, Root: p.ExitNotApplicable, Workload: p.ExitNotApplicable}, BeforeConstruction: true}
}

func FailedOpen(cause error, info SessionInfo, stop p.StopEvidence) *OpenError {
	if !stop.ConfirmsStop() {
		cause = errors.Join(ErrUncertain, cause)
	}
	return &OpenError{Cause: cause, Stop: &stop, Handle: info.Handle, InstanceID: info.InstanceID, BeforeConstruction: false}
}

func FailedOpenSession(cause error, session Session, stop p.StopEvidence) error {
	return (&AgentSession{native: session}).FailedOpen(cause, stop)
}

func (s *AgentSession) FailedOpen(cause error, stop p.StopEvidence) error {
	failure := FailedOpen(cause, s.Info(), stop)
	failure.Session = s
	return failure
}
