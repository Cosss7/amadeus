package executor

import (
	"context"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter"
)

type liveSession struct {
	*adapter.AgentSession
	updatesClosed bool // guarded by Executor.mu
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
