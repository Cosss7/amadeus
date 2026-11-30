package executor

import (
	"context"
	"fmt"
	"log"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter"
)

// retryIdentity keeps the opened session and retries the submission checkpoint
// until storage recovers or a stop/shutdown settles the attempt. The input is
// still unsubmitted, so a cancel can close the session without inventing a
// native activity; successful retry continues with the normal submission path.
func (r *Executor) retryIdentity(session adapter.Session, d p.Dispatch, cause error) bool {
	info := session.Info()
	delay := 20 * time.Millisecond
	reported := ""
	for {
		r.mu.Lock()
		if r.closed {
			r.mu.Unlock()
			r.abandonUnpersistedIdentity(session, d, cause)
			return false
		}
		current, exists, err := r.journal.get(d.CommandID)
		if err == nil && !exists {
			r.mu.Unlock()
			r.abandonUnpersistedIdentity(session, d, cause)
			return false
		}
		if err == nil && (current.Result != nil || current.Receipt.Admission == p.Rejected) {
			r.mu.Unlock()
			r.abandonUnpersistedIdentity(session, d, cause)
			return false
		}
		if err == nil && current.CancelRequested {
			r.mu.Unlock()
			r.cancelConstructedSession(session, d)
			return false
		}
		if err == nil {
			current.Receipt.InstanceID = info.InstanceID
			if info.Handle != nil && info.Handle.Validate() == nil {
				handle := *info.Handle
				current.Handle, current.Receipt.Handle = &handle, &handle
			}
			current.Stage = "submitting"
			err = r.journal.put(current, current.Receipt)
		}
		r.mu.Unlock()
		if err == nil {
			return true
		}
		if err.Error() != reported {
			log.Printf("persist execution identity: %v", err)
			reported = err.Error()
		}
		timer := time.NewTimer(delay)
		select {
		case <-r.ctx.Done():
			timer.Stop()
			r.abandonUnpersistedIdentity(session, d, cause)
			return false
		case <-r.factContext.Done():
			timer.Stop()
			r.abandonUnpersistedIdentity(session, d, cause)
			return false
		case <-timer.C:
		}
		delay = min(delay*2, 250*time.Millisecond)
	}
}

// The new instance is visible to cancellation only after its identity is durable.
func (r *Executor) cancelConstructedSession(session adapter.Session, dispatch p.Dispatch) {
	info := session.Info()
	if err := r.persistTerminal("constructed cancellation identity", func() error {
		r.mu.Lock()
		defer r.mu.Unlock()
		current, _, err := r.journal.get(dispatch.CommandID)
		if err != nil {
			return err
		}
		current.Receipt.InstanceID = info.InstanceID
		if info.Handle != nil && info.Handle.Validate() == nil {
			handle := *info.Handle
			current.Handle, current.Receipt.Handle = &handle, &handle
		}
		return r.journal.put(current)
	}); err != nil {
		r.abandonUnpersistedIdentity(session, dispatch, err)
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	proof, _ := session.Close(ctx)
	cancel()
	if !proof.ConfirmsRelease(true) {
		return
	}
	_ = r.persistTerminal("constructed cancellation", func() error {
		r.mu.Lock()
		defer r.mu.Unlock()
		current, _, err := r.journal.get(dispatch.CommandID)
		if err != nil {
			return err
		}
		if err := r.cancelUnsubmittedLocked(&current, &proof); err != nil {
			return err
		}
		r.releaseAbandonedLocked(current, info.InstanceID)
		return nil
	})
}

// abandonUnpersistedIdentity closes the native session when the submission
// checkpoint cannot be saved and no retry remains. No input was submitted, so
// closing and recording a terminal fact is safe; retrying that fact keeps the
// stop proof durable even if storage recovers later.
func (r *Executor) abandonUnpersistedIdentity(session adapter.Session, d p.Dispatch, cause error) {
	info := session.Info()
	cleanup, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	proof, closeErr := session.Close(cleanup)
	cancel()
	if proof.Mode == "" {
		proof.Mode = p.InterruptProcess
	}
	if proof.Root == "" {
		proof.Root = p.ExitUnproven
	}
	if proof.Workload == "" {
		proof.Workload = p.ExitUnproven
	}
	if closeErr != nil {
		if proof.Detail == "" {
			proof.Detail = closeErr.Error()
		}
		log.Printf("close unsubmitted execution after identity persistence failure: %v", closeErr)
	}
	if !proof.ConfirmsRelease(true) {
		return
	}
	_ = r.persistTerminal("unsubmitted execution failure", func() error {
		r.mu.Lock()
		defer r.mu.Unlock()
		current, exists, err := r.journal.get(d.CommandID)
		if err != nil {
			return err
		}
		if !exists {
			return fmt.Errorf("execution record for %s disappeared", d.CommandID)
		}
		if current.Result != nil || current.Receipt.Admission == p.Rejected {
			r.releaseAbandonedLocked(current, info.InstanceID)
			return nil
		}
		current.Receipt.InstanceID = info.InstanceID
		if info.Handle != nil && info.Handle.Validate() == nil {
			handle := *info.Handle
			current.Handle, current.Receipt.Handle = &handle, &handle
		}
		current.Receipt.Stop = &proof
		if current.CancelRequested {
			if err := r.cancelUnsubmittedLocked(&current, &proof); err != nil {
				return err
			}
		} else {
			current.LastSeq++
			current.Result = &p.Result{
				Execution:  current.Execution,
				InstanceID: info.InstanceID,
				CommandID:  current.CommandID,
				Seq:        current.LastSeq,
				OccurredAt: time.Now().UTC(),
				State:      p.Failed,
				Failure:    &p.Failure{Code: "identity_unavailable", Message: "执行身份无法持久保存，输入未提交；本轮未执行"},
				Stop:       &proof,
				Handle:     current.Handle,
			}
			current.Cleanup, current.Stage = &proof, "stopped"
			if err := r.journal.put(current, current.Result); err != nil {
				return err
			}
			delete(r.active, current.CommandID)
			r.notify()
		}
		r.releaseAbandonedLocked(current, info.InstanceID)
		return nil
	})
}

// Caller holds mu. The session is already closed; only the bookkeeping remains.
func (r *Executor) releaseAbandonedLocked(rec record, instanceID string) {
	delete(r.active, rec.CommandID)
	if live := r.sessions[rec.Execution.SessionID]; live != nil && live.Info().InstanceID == instanceID {
		delete(r.sessions, rec.Execution.SessionID)
		delete(r.sessionConfigs, rec.Execution.SessionID)
	}
}
