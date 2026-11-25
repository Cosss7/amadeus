package runtime

import (
	"context"
	"errors"
	"fmt"
	"log"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
)

func (r *Runtime) sessionNotCreatedLocked(rec record) bool {
	if rec.Stage != "admitted" || rec.Started || rec.Handle != nil || rec.Receipt.Handle != nil || rec.Receipt.InstanceID != "" || rec.Receipt.Admission != p.Admitted || r.sessions[rec.Execution.SessionID] != nil {
		return false
	}
	return rec.requestedFirstSession()
}

func (r *Runtime) cancelUnsubmittedLocked(rec *record, proof *p.StopEvidence) error {
	if rec.Result != nil {
		return nil
	}
	notCreated := proof == nil && r.sessionNotCreatedLocked(*rec)
	if proof == nil {
		proof = &p.StopEvidence{Mode: p.InterruptNone, ActivityStopped: true, Root: p.ExitNotApplicable, Workload: p.ExitNotApplicable, Detail: "input was not submitted"}
	}
	instance := rec.Receipt.InstanceID
	if instance == "" {
		instance = "admission-" + newID()
	}
	rec.Receipt.InstanceID = instance
	rec.LastSeq++
	rec.Result = &p.Result{Execution: rec.Execution, InstanceID: instance, CommandID: rec.CommandID, Seq: rec.LastSeq, OccurredAt: time.Now().UTC(), State: p.Cancelled, Stop: proof, Handle: rec.Handle, SessionNotCreated: notCreated}
	rec.Cleanup, rec.Stage = proof, "stopped"
	if err := r.journal.put(*rec, rec.Result); err != nil {
		return err
	}
	delete(r.active, rec.CommandID)
	r.notify()
	return nil
}
func (r *Runtime) cancelCommand(command p.Cancel) error {
	if command.Execution.NodeID != r.config.NodeID {
		return fmt.Errorf("cancel targets another node")
	}
	fingerprint, err := p.Encode("command", command)
	if err != nil {
		return err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return engine.ErrClosed
	}
	if _, exists, err := r.journal.getWorkspaceCommand(command.CommandID); err != nil {
		return err
	} else if exists {
		return engine.ErrConflict
	}
	if _, exists, err := r.journal.getProjectCommand(command.CommandID); err != nil {
		return err
	} else if exists {
		return engine.ErrConflict
	}
	prior, exists, err := r.journal.get(command.CommandID)
	if err != nil {
		return err
	}
	if exists && (prior.Kind != "cancel" || prior.Fingerprint != string(fingerprint)) {
		return engine.ErrConflict
	}
	if exists && (prior.Receipt.Admission == p.Accepted && prior.Receipt.Stop.ConfirmsRelease(false) || prior.Receipt.Admission == p.Rejected) {
		err := r.journal.enqueue(prior.Receipt)
		r.notify()
		return err
	}
	if !exists {
		prior = record{Kind: "cancel", CommandID: command.CommandID, Execution: command.Execution, Fingerprint: string(fingerprint), Receipt: p.Receipt{CommandID: command.CommandID, Execution: command.Execution, InstanceID: command.InstanceID, Admission: p.Admitted}}
		if err := r.journal.put(prior, prior.Receipt); err != nil {
			return err
		}
	}
	records, err := r.journal.all()
	if err != nil {
		return err
	}
	for _, target := range records {
		if target.Kind == "cancel" || target.Execution != command.Execution {
			continue
		}
		if command.InstanceID != "" && target.Receipt.InstanceID != "" && command.InstanceID != target.Receipt.InstanceID {
			return engine.ErrStaleActivity
		}
		target.CancelRequested = true
		if err := r.journal.put(target); err != nil {
			return err
		}
		if target.Result == nil && target.Stage == "admitted" && target.Receipt.Admission == p.Admitted && (command.InstanceID == "" || command.InstanceID == target.Receipt.InstanceID) {
			if err := r.cancelUnsubmittedLocked(&target, nil); err != nil {
				return err
			}
		}
		break
	}
	if !r.cancelTasks[command.CommandID] {
		r.cancelTasks[command.CommandID] = true
		r.wg.Add(1)
		go func() {
			defer r.wg.Done()
			defer func() { r.mu.Lock(); delete(r.cancelTasks, command.CommandID); r.mu.Unlock() }()
			r.performCancel(command)
		}()
	}
	r.notify()
	return nil
}

// The cancellation receipt owns this proof independently of native event seq.
// Save both records and the receipt before releasing capacity or the instance.
func (r *Runtime) finishCancelLocked(command p.Cancel, target record, proof *p.StopEvidence) error {
	cancellation, exists, err := r.journal.get(command.CommandID)
	if err != nil {
		return err
	}
	if !exists {
		return fmt.Errorf("cancel command was not persisted")
	}
	instance := target.Receipt.InstanceID
	if instance == "" {
		instance = command.InstanceID
	}
	if instance == "" {
		instance = "admission-" + newID()
	}
	cancellation.Receipt = p.Receipt{CommandID: command.CommandID, Execution: command.Execution, InstanceID: instance, Admission: p.Accepted, Stop: proof, Handle: target.Handle}
	released := proof.ConfirmsRelease(target.Workspace != nil)
	if released {
		target.CancelRequested, target.Cleanup, target.Stage = true, proof, "stopped"
	}
	if err := r.journal.putRecords([]record{target, cancellation}, cancellation.Receipt); err != nil {
		return err
	}
	if released {
		delete(r.active, target.CommandID)
		if session := r.sessions[target.Execution.SessionID]; session != nil && session.Info().InstanceID == instance && !proof.SessionUsable {
			delete(r.sessions, target.Execution.SessionID)
			delete(r.sessionConfigs, target.Execution.SessionID)
		}
	}
	r.notify()
	return nil
}

func (r *Runtime) performCancel(command p.Cancel) {
	ctx, cancel := context.WithTimeout(r.ctx, 3*time.Second)
	defer cancel()
	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	var proof *p.StopEvidence
	var stoppedInfo *engine.SessionInfo
	var stopErr error
	for {
		r.mu.Lock()
		records, err := r.journal.all()
		var target *record
		workspace := false
		if err == nil {
			for _, rec := range records {
				if rec.Kind != "cancel" && rec.Execution == command.Execution {
					copy := rec
					target = &copy
					break
				}
			}
		}
		if target != nil {
			workspace = target.Workspace != nil
			if stoppedInfo != nil && (target.Receipt.InstanceID == "" || target.Receipt.InstanceID == stoppedInfo.InstanceID) {
				target.Receipt.InstanceID = stoppedInfo.InstanceID
				if target.Handle == nil && stoppedInfo.Handle != nil {
					target.Handle, target.Receipt.Handle = stoppedInfo.Handle, stoppedInfo.Handle
				}
			}
			confirmed := releaseProof(*target, proof)
			if workspace && target.ObservedResult != nil && target.Result == nil {
				// The collector owns the workspace until it has saved the result.
				confirmed = nil
			}
			if target.Result != nil && r.active[target.CommandID] && confirmed != nil && confirmed.SessionUsable {
				// An ended turn may still need its instance closed before reuse.
				confirmed = nil
			}
			if confirmed != nil {
				err = r.finishCancelLocked(command, *target, confirmed)
				r.mu.Unlock()
				if err != nil {
					log.Printf("persist cancel proof: %v", err)
				}
				return
			}
		}
		var session *liveSession
		var pending *terminalProgress
		if target != nil {
			session = r.sessions[target.Execution.SessionID]
			pending = r.terminals[target.CommandID]
			instance := target.Receipt.InstanceID
			if session != nil && (workspace && instance == "" || instance != "" && session.Info().InstanceID != instance) {
				session = nil
			}
		}
		r.mu.Unlock()
		if err != nil {
			return
		}
		if session != nil && proof == nil {
			var result p.StopEvidence
			var interruptErr error
			if pending != nil {
				var observed *p.StopEvidence
				observed, interruptErr = r.closeTerminal(ctx, session, pending)
				if observed != nil {
					result = *observed
				}
			} else if workspace {
				result, interruptErr = session.Close(ctx)
			} else {
				result, interruptErr = session.stopActivity(ctx, command.Execution.ActivityID)
			}
			stopErr = interruptErr
			if interruptErr == nil || result.ConfirmsStop() {
				proof = &result
				if result.ConfirmsStop() {
					info := session.Info()
					stoppedInfo = &info
				}
			} else if !errors.Is(interruptErr, engine.ErrStaleActivity) {
				proof = &result
			}
		}
		if proof.ConfirmsRelease(workspace) {
			// Even shutdown cancellation must durably save a proven stop through
			// the two-record transaction, rather than a weaker timeout receipt.
			continue
		}
		select {
		case <-ctx.Done():
			r.mu.Lock()
			rec, ok, err := r.journal.get(command.CommandID)
			if err == nil && ok {
				rec.Receipt.Admission, rec.Receipt.Phase = p.Unknown, p.PhaseStop
				if rec.Receipt.Failure == nil {
					message := "target activity or tool workload stop is not proven"
					if stopErr != nil {
						message = stopErr.Error()
					}
					rec.Receipt.Failure = &p.Failure{Code: "stop_unproven", Message: message, UserMessage: "尚未确认原执行及其工具负载已停止"}
				}
				if proof != nil && proof.Validate() == nil {
					rec.Receipt.Stop = proof
				}
				err = r.journal.put(rec, rec.Receipt)
			}
			r.mu.Unlock()
			if err != nil {
				log.Printf("persist unknown cancel: %v", err)
			}
			r.notify()
			return
		case <-ticker.C:
		}
	}
}
