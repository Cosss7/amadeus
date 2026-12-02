// Package process starts drivers in an owned OS workload scope. Signals and
// observed root/workload exits are separate; a timeout never proves cleanup.
package process

import (
	"context"
	"errors"
	"os/exec"
	"sync"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

type Scope struct {
	Cmd      *exec.Cmd
	done     chan struct{}
	mu       sync.Mutex
	waitErr  error
	platform platformScope
}

// StartError separates a failure before the process exists from a cleanup
// failure after cmd.Start. BeforeStart failures can be refused as not created;
// attach failures must carry the observed root and workload cleanup instead.
type StartError struct {
	Cause       error
	BeforeStart bool
	Stop        *p.StopEvidence
}

func (e *StartError) Error() string { return e.Cause.Error() }
func (e *StartError) Unwrap() error { return e.Cause }

func Start(cmd *exec.Cmd) (*Scope, error) {
	s := &Scope{Cmd: cmd, done: make(chan struct{})}
	if err := s.platform.prepare(cmd); err != nil {
		return nil, &StartError{Cause: err, BeforeStart: true}
	}
	if err := cmd.Start(); err != nil {
		s.platform.release()
		return nil, &StartError{Cause: err, BeforeStart: true}
	}
	if err := s.platform.attach(cmd); err != nil {
		killErr := cmd.Process.Kill()
		waitErr := cmd.Wait()
		cause := errors.Join(err, killErr, waitErr)
		root := p.ExitExited
		var exitErr *exec.ExitError
		if waitErr != nil && !errors.As(waitErr, &exitErr) {
			root = p.ExitUnproven
		}
		workload := p.ExitUnproven
		if empty, emptyErr := s.platform.empty(cmd); emptyErr == nil && empty {
			workload = p.ExitExited
		}
		proof := p.StopEvidence{Mode: p.InterruptProcess, Requested: true, ActivityStopped: root == p.ExitExited, Root: root, Workload: workload}
		proof.Detail = cause.Error()
		s.platform.release()
		return nil, &StartError{Cause: cause, Stop: &proof}
	}
	go func() { err := cmd.Wait(); s.mu.Lock(); s.waitErr = err; s.mu.Unlock(); close(s.done) }()
	return s, nil
}
func (s *Scope) Done() <-chan struct{} { return s.done }
func (s *Scope) WaitError() error      { s.mu.Lock(); defer s.mu.Unlock(); return s.waitErr }
func (s *Scope) Evidence() p.StopEvidence {
	root := p.ExitLive
	select {
	case <-s.done:
		root = p.ExitExited
	default:
	}
	workload := p.ExitUnproven
	if empty, err := s.platform.empty(s.Cmd); err == nil {
		if empty {
			workload = p.ExitExited
		} else {
			workload = p.ExitLive
		}
	}
	return p.StopEvidence{Mode: p.InterruptProcess, ActivityStopped: root == p.ExitExited, Root: root, Workload: workload}
}
func (s *Scope) Stop(ctx context.Context) (p.StopEvidence, error) {
	requestErr := s.platform.terminate(s.Cmd)
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for {
		proof := s.Evidence()
		proof.Requested = true
		if proof.ConfirmsStop() {
			s.platform.release()
			return proof, nil
		}
		select {
		case <-ctx.Done():
			proof.Detail = "process cleanup was not confirmed"
			return proof, errors.Join(ctx.Err(), requestErr)
		case <-ticker.C:
		}
	}
}
