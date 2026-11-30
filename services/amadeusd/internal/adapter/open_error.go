package adapter

import (
	"errors"

	p "github.com/Cosss7/amadeus/packages/protocol"
	backend "github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/driver"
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
	return wrapOpenError(backend.BeforeOpen(cause))
}

func failedOpen(cause error, info SessionInfo, stop p.StopEvidence) *OpenError {
	return wrapOpenError(backend.FailedOpen(cause, info, stop))
}

func (s *AgentSession) FailedOpen(cause error, stop p.StopEvidence) error {
	failure := failedOpen(cause, s.Info(), stop)
	failure.Session = s
	return failure
}

func translateOpenError(err error) error {
	var opened *backend.OpenError
	if !errors.As(err, &opened) {
		return err
	}
	return wrapOpenError(opened)
}

func wrapOpenError(opened *backend.OpenError) *OpenError {
	failure := &OpenError{
		Cause:              opened.Cause,
		Stop:               opened.Stop,
		Handle:             opened.Handle,
		InstanceID:         opened.InstanceID,
		BeforeConstruction: opened.BeforeConstruction,
	}
	if !nilValue(opened.Session) {
		failure.Session = &AgentSession{native: opened.Session}
	}
	return failure
}
