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

func (r *Runtime) input(ctx context.Context, input p.Input) error {
	r.mu.Lock()
	session := r.sessions[input.Execution.SessionID]
	configuration := r.sessionConfigs[input.Execution.SessionID]
	r.mu.Unlock()
	if session == nil || session.Info().InstanceID != input.InstanceID {
		return engine.ErrStaleActivity
	}
	config := configuration.Config
	config.Cwd = configuration.Repository
	return r.dispatch(ctx, p.Dispatch{CommandID: input.CommandID, Execution: input.Execution, Config: config, Input: input.Text, Resume: session.Info().Handle, Workspace: configuration.Workspace})
}
func (r *Runtime) sessionNotCreatedLocked(rec record) bool {
	if rec.Stage != "admitted" || rec.Started || rec.Handle != nil || rec.Receipt.Handle != nil || rec.Receipt.InstanceID != "" || rec.Receipt.Admission != p.Admitted || r.sessions[rec.Execution.SessionID] != nil {
		return false
	}
	frame, err := p.Decode([]byte(rec.Fingerprint))
	if err != nil {
		return false
	}
	dispatch, ok := frame.Message.(*p.Dispatch)
	return ok && dispatch.Resume == nil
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
	if exists && (prior.Receipt.Admission == p.Accepted || prior.Receipt.Admission == p.Rejected) {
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
		if err := r.journal.put(target, target.Receipt); err != nil {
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
func provenStop(target record, local *p.StopEvidence) *p.StopEvidence {
	proofs := []*p.StopEvidence{target.Cleanup}
	if target.Result != nil {
		proofs = append(proofs, target.Result.Stop)
	}
	if target.ObservedResult != nil {
		proofs = append(proofs, target.ObservedResult.Stop)
	}
	proofs = append(proofs, target.Receipt.Stop, local)
	for _, proof := range proofs {
		if proof != nil && proof.ConfirmsStop() {
			return proof
		}
	}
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
	if proof != nil && proof.ConfirmsStop() {
		target.CancelRequested, target.Cleanup, target.Stage = true, proof, "stopped"
	}
	if err := r.journal.putRecords([]record{target, cancellation}, cancellation.Receipt); err != nil {
		return err
	}
	if proof != nil && proof.ConfirmsStop() {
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
	for {
		r.mu.Lock()
		records, err := r.journal.all()
		var target *record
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
			if stoppedInfo != nil && (target.Receipt.InstanceID == "" || target.Receipt.InstanceID == stoppedInfo.InstanceID) {
				target.Receipt.InstanceID = stoppedInfo.InstanceID
				if target.Handle == nil && stoppedInfo.Handle != nil {
					target.Handle, target.Receipt.Handle = stoppedInfo.Handle, stoppedInfo.Handle
				}
			}
			confirmed := provenStop(*target, proof)
			if target.Workspace != nil && target.ObservedResult != nil && target.Result == nil {
				// The collector is already closing/sampling this workspace. Let its
				// original result finish before a stop receipt can release the slot.
				confirmed = nil
			}
			terminal := target.Result != nil || target.ObservedResult != nil || target.Receipt.Admission == p.Rejected
			if confirmed != nil || terminal {
				err = r.finishCancelLocked(command, *target, confirmed)
				r.mu.Unlock()
				if err != nil {
					log.Printf("persist cancel proof: %v", err)
				}
				return
			}
		}
		var session engine.Session
		var pending *terminalProgress
		if target != nil {
			session = r.sessions[target.Execution.SessionID]
			pending = r.terminals[target.CommandID]
			if session != nil && target.Receipt.InstanceID != "" && session.Info().InstanceID != target.Receipt.InstanceID {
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
			} else if interrupter, ok := session.(engine.Interrupter); ok && session.Info().Capabilities.Interrupt != p.InterruptNone {
				result, interruptErr = interrupter.Interrupt(ctx, command.Execution.ActivityID)
			} else {
				result, interruptErr = session.Close(ctx)
			}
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
		if proof != nil && proof.ConfirmsStop() {
			// Even shutdown cancellation must durably save a proven stop through
			// the two-record transaction, rather than a weaker timeout receipt.
			continue
		}
		select {
		case <-ctx.Done():
			r.mu.Lock()
			rec, ok, err := r.journal.get(command.CommandID)
			if err == nil && ok {
				rec.Receipt.Admission = p.Unknown
				rec.Receipt.Failure = &p.Failure{Code: "stop_unproven", Message: "target activity or tool workload stop is not proven; execution was not replayed"}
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
