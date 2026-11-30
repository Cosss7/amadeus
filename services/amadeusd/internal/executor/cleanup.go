package executor

import (
	"context"
	"sync"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter"
)

// A native instance can have several owners trying to stop it, even after it
// has been removed from Executor.sessions. Keep the operation with the instance.
type liveSession struct {
	adapter.Session
	updatesClosed bool // guarded by Executor.mu
	stopMu        sync.Mutex
	stop          *sessionStop
}

type sessionStop struct {
	activity  string
	done      chan struct{}
	proof     p.StopEvidence
	err       error
	closed    bool
	cancelled bool
}

func (s *liveSession) Close(ctx context.Context) (p.StopEvidence, error) {
	return s.stopNative(ctx, "")
}

func (s *liveSession) stopActivity(ctx context.Context, activity string) (p.StopEvidence, error) {
	if _, ok := s.Session.(adapter.Interrupter); !ok || s.Info().Capabilities.Interrupt == p.InterruptNone {
		return s.Close(ctx)
	}
	return s.stopNative(ctx, activity)
}

func (s *liveSession) stopNative(ctx context.Context, activity string) (p.StopEvidence, error) {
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
				// A turn interrupt cannot satisfy a request to close a live instance.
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
		if activity == "" {
			attempt.proof, attempt.err = s.Session.Close(ctx)
		} else {
			attempt.proof, attempt.err = s.Session.(adapter.Interrupter).Interrupt(ctx, activity)
		}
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

func releaseProof(target record, local *p.StopEvidence) *p.StopEvidence {
	proofs := []*p.StopEvidence{target.Cleanup}
	if target.Result != nil {
		proofs = append(proofs, target.Result.Stop)
	}
	if target.ObservedResult != nil {
		proofs = append(proofs, target.ObservedResult.Stop)
	}
	proofs = append(proofs, target.Receipt.Stop, local)
	for _, proof := range proofs {
		if proof.ConfirmsRelease(target.Workspace != nil) {
			return proof
		}
	}
	return nil
}

func (r *Executor) retrySessionCleanup(result *p.Result, session *liveSession) {
	for delay := time.Second; ; delay = min(delay*2, 10*time.Second) {
		timer := time.NewTimer(delay)
		select {
		case <-r.ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		r.mu.Lock()
		live := r.ownsCleanupLocked(result, session)
		r.mu.Unlock()
		if !live {
			return
		}
		ctx, cancel := context.WithTimeout(r.ctx, time.Second)
		proof, _ := session.Close(ctx)
		cancel()
		if !proof.ConfirmsRelease(true) {
			continue
		}
		_ = r.persistTerminal("retried session cleanup", func() error {
			r.mu.Lock()
			defer r.mu.Unlock()
			if !r.ownsCleanupLocked(result, session) {
				return nil
			}
			current, found, err := r.journal.get(result.CommandID)
			if err != nil {
				return err
			}
			if !found || current.Result == nil || current.Execution != result.Execution ||
				current.Receipt.InstanceID != result.InstanceID || current.Result.Seq != result.Seq {
				return nil
			}
			if err := r.saveStopObservationLocked(current, proof); err != nil {
				return err
			}
			delete(r.active, current.CommandID)
			delete(r.sessions, current.Execution.SessionID)
			delete(r.sessionConfigs, current.Execution.SessionID)
			return nil
		})
		return
	}
}

// Caller holds mu. The command owns the slot and this exact native instance.
func (r *Executor) ownsCleanupLocked(result *p.Result, session *liveSession) bool {
	return r.active[result.CommandID] && r.sessions[result.Execution.SessionID] == session
}

func (r *Executor) saveStopObservationLocked(rec record, proof p.StopEvidence) error {
	rec.LastSeq++
	rec.Cleanup = &proof
	event := p.Event{Execution: rec.Execution, CommandID: rec.CommandID, InstanceID: rec.Receipt.InstanceID, Seq: rec.LastSeq, OccurredAt: time.Now().UTC(), Kind: p.StopReported, Stop: &proof}
	if err := r.journal.put(rec, event); err != nil {
		return err
	}
	r.notify()
	return nil
}
