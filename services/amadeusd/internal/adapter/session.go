package adapter

import (
	"context"
	"fmt"
	"sync"

	p "github.com/Cosss7/amadeus/packages/protocol"
	backend "github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/driver"
)

// AgentSession is the adapter's handle to an open agent session.
type AgentSession struct {
	native backend.Session
	stopMu sync.Mutex
	stop   *sessionStop
}

func (s *AgentSession) Info() SessionInfo { return s.native.Info() }

func (s *AgentSession) Submit(ctx context.Context, input p.Input) (p.Receipt, error) {
	return s.native.Submit(ctx, input)
}

func (s *AgentSession) Updates() <-chan Update { return s.native.Updates() }

// RefreshTools prepares an idle session for its next activity. A false result
// allows the caller to release this instance and resume the same history.
func (s *AgentSession) RefreshTools(environment map[string]string) (bool, error) {
	if updater, ok := s.native.(backend.ToolEnvironmentUpdater); ok {
		err := updater.SetToolEnvironment(environment)
		return err == nil, err
	}
	if !s.Info().Capabilities.Resume {
		return false, fmt.Errorf("%w: cached instance cannot replace its tool identity or resume safely", ErrUnsupported)
	}
	return false, nil
}

type sessionStop struct {
	activity  string
	done      chan struct{}
	proof     p.StopEvidence
	err       error
	closed    bool
	cancelled bool
}

func (s *AgentSession) Close(ctx context.Context) (p.StopEvidence, error) {
	return s.stopNative(ctx, "", s.native.Close)
}

func (s *AgentSession) StopActivity(ctx context.Context, activity string) (p.StopEvidence, error) {
	interrupter, ok := s.native.(backend.Interrupter)
	if !ok || activity == "" || s.Info().Capabilities.Interrupt == p.InterruptNone {
		return s.Close(ctx)
	}
	return s.stopNative(ctx, activity, func(ctx context.Context) (p.StopEvidence, error) {
		return interrupter.Interrupt(ctx, activity)
	})
}

// Multiple callers can try to stop the same native instance. A completed close
// also satisfies a request to interrupt, while an interrupt may leave it open.
func (s *AgentSession) stopNative(ctx context.Context, activity string, stop func(context.Context) (p.StopEvidence, error)) (p.StopEvidence, error) {
	for {
		s.stopMu.Lock()
		prior := s.stop
		if prior != nil {
			s.stopMu.Unlock()
			select {
			case <-prior.done:
				if prior.closed || !prior.cancelled && (prior.activity == "" || prior.activity == activity) {
					return prior.proof, prior.err
				}
				continue
			case <-ctx.Done():
				return p.StopEvidence{}, ctx.Err()
			}
		}
		if err := ctx.Err(); err != nil {
			s.stopMu.Unlock()
			return p.StopEvidence{}, err
		}
		attempt := &sessionStop{activity: activity, done: make(chan struct{})}
		s.stop = attempt
		s.stopMu.Unlock()
		attempt.proof, attempt.err = stop(ctx)
		attempt.closed = attempt.proof.ConfirmsRelease(true) && (activity == "" || attempt.proof.Mode == p.InterruptProcess)
		attempt.cancelled = ctx.Err() != nil && !attempt.proof.ConfirmsRelease(activity == "")
		s.stopMu.Lock()
		if !attempt.closed {
			s.stop = nil
		}
		close(attempt.done)
		s.stopMu.Unlock()
		return attempt.proof, attempt.err
	}
}
