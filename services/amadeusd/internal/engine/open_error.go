package engine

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
}

func (e *OpenError) Error() string { return e.Cause.Error() }
func (e *OpenError) Unwrap() error { return e.Cause }

// BeforeOpen records a failure before this factory created a runtime. It does
// not remove or replace any previously bound native history.
func BeforeOpen(cause error) error {
	return &OpenError{Cause: cause, Stop: &p.StopEvidence{Mode: p.InterruptNone, ActivityStopped: true, Root: p.ExitNotApplicable, Workload: p.ExitNotApplicable}, BeforeConstruction: true}
}

func FailedOpen(cause error, info SessionInfo, stop p.StopEvidence) error {
	if !stop.ConfirmsStop() {
		cause = errors.Join(ErrUncertain, cause)
	}
	return &OpenError{Cause: cause, Stop: &stop, Handle: info.Handle, InstanceID: info.InstanceID, BeforeConstruction: false}
}
