package runtime

import (
	"context"
	"errors"
	"fmt"
	"log"
	"reflect"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
)

func noProcess() *p.StopEvidence {
	return &p.StopEvidence{Mode: p.InterruptNone, ActivityStopped: true, Root: p.ExitNotApplicable, Workload: p.ExitNotApplicable}
}

func (rec record) requestedFirstSession() bool {
	frame, err := p.Decode([]byte(rec.Fingerprint))
	if err != nil {
		return false
	}
	dispatch, ok := frame.Message.(*p.Dispatch)
	return ok && dispatch.Resume == nil
}

func executionIssue(rec record, phase p.ExecutionPhase, code, message, userMessage string, stop *p.StopEvidence) p.ExecutionIssue {
	return p.ExecutionIssue{
		CommandID: rec.CommandID, Execution: rec.Execution, InstanceID: rec.Receipt.InstanceID, Phase: phase,
		Failure: p.Failure{Code: code, Message: message, UserMessage: userMessage}, Stop: stop,
	}
}

func (rec record) hasIssue(phase p.ExecutionPhase) bool {
	for _, issue := range rec.Issues {
		if issue.Phase == phase {
			return true
		}
	}
	return false
}

// Persist the issue and its delivery without changing the input decision.
func (j *journal) saveIssue(rec record, issue p.ExecutionIssue) error {
	for _, prior := range rec.Issues {
		if reflect.DeepEqual(prior, issue) {
			return nil
		}
	}
	if issue.Stop.ConfirmsRelease(rec.Workspace != nil) {
		rec.Cleanup = strongerStop(rec.Cleanup, issue.Stop)
	}
	rec.Issues = append(rec.Issues, issue)
	return j.put(rec, issue)
}

func (r *Runtime) collectEvidence(session *liveSession, update engine.Update) {
	commandID := ""
	if update.Issue != nil {
		commandID = update.Issue.CommandID
	} else {
		commandID = update.Receipt.CommandID
	}
	_ = r.persistTerminal("execution evidence", func() error {
		r.mu.Lock()
		defer r.mu.Unlock()
		rec, exists, err := r.journal.get(commandID)
		if err != nil || !exists {
			return err
		}
		if rec.Receipt.InstanceID != session.Info().InstanceID {
			return nil
		}
		if update.Receipt != nil {
			receipt := *update.Receipt
			if receipt.Execution != rec.Execution || receipt.InstanceID != rec.Receipt.InstanceID || rec.Receipt.Admission == p.Rejected {
				return nil
			}
			err := r.saveSubmissionLocked(rec, receipt)
			if errors.Is(err, engine.ErrConflict) {
				log.Printf("ignore conflicting late input receipt: %v", err)
				return nil
			}
			return err
		}
		issue := *update.Issue
		if issue.Execution != rec.Execution || issue.InstanceID != rec.Receipt.InstanceID {
			return nil
		}
		if err := r.journal.saveIssue(rec, issue); err != nil {
			return err
		}
		if issue.Stop.ConfirmsRelease(rec.Workspace != nil) && rec.ObservedResult == nil {
			r.releaseLocked(rec, issue.Stop.SessionUsable)
		}
		r.notify()
		return nil
	})
}

// Caller holds mu. A later receipt may establish acceptance, but a failed
// observation of submission cannot revoke the prior evidence.
func (r *Runtime) saveSubmissionLocked(rec record, receipt p.Receipt) error {
	if receipt.CommandID != rec.CommandID || receipt.Execution != rec.Execution || receipt.InstanceID != rec.Receipt.InstanceID {
		return fmt.Errorf("%w: submission receipt does not match its command and instance", engine.ErrConflict)
	}
	receipt.NodeAdmitted = rec.Receipt.NodeAdmitted
	if receipt.Handle == nil {
		receipt.Handle = rec.Handle
	}
	if receipt.Handle != nil {
		if rec.Handle != nil && !reflect.DeepEqual(rec.Handle, receipt.Handle) {
			return fmt.Errorf("%w: submission receipt changes native session", engine.ErrConflict)
		}
		rec.Handle = receipt.Handle
	}
	if receipt.Failure != nil && rec.SubmissionFailure == nil {
		rec.SubmissionFailure = receipt.Failure
	}
	switch {
	case receipt.Admission == p.Rejected && (rec.Receipt.Admission == p.Accepted || rec.Started || rec.Result != nil || rec.ObservedResult != nil):
		return fmt.Errorf("%w: submission rejection conflicts with native execution", engine.ErrConflict)
	case receipt.Admission == p.Accepted && rec.Receipt.Admission == p.Rejected:
		return fmt.Errorf("%w: submission acceptance conflicts with rejected input", engine.ErrConflict)
	case receipt.Admission == p.Accepted && rec.Receipt.NativeMessageID != "":
		if receipt.NativeMessageID != "" && receipt.NativeMessageID != rec.Receipt.NativeMessageID {
			return fmt.Errorf("%w: submission receipt changes native message", engine.ErrConflict)
		}
		receipt.NativeMessageID = rec.Receipt.NativeMessageID
		rec.Receipt = receipt
	case rec.Receipt.Admission == p.Accepted && receipt.Admission != p.Accepted:
		// Deliver the earlier submission failure as well, preserving accepted input.
	default:
		rec.Receipt = receipt
	}
	if err := receipt.Validate(); err != nil {
		return fmt.Errorf("%w: invalid submission receipt: %v", engine.ErrConflict, err)
	}
	if err := r.journal.put(rec, receipt); err != nil {
		return err
	}
	r.notify()
	return nil
}

func (r *Runtime) releaseLocked(rec record, keepSession bool) {
	delete(r.active, rec.CommandID)
	session := r.sessions[rec.Execution.SessionID]
	if !keepSession && session != nil && session.Info().InstanceID == rec.Receipt.InstanceID {
		delete(r.sessions, rec.Execution.SessionID)
		delete(r.sessionConfigs, rec.Execution.SessionID)
	}
}

func (r *Runtime) cleanupRejected(session *liveSession, commandID string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	proof, closeErr := session.Close(ctx)
	cancel()
	return r.persistTerminal("rejected input cleanup", func() error {
		r.mu.Lock()
		defer r.mu.Unlock()
		rec, exists, err := r.journal.get(commandID)
		if err != nil || !exists || releaseProof(rec, nil) != nil {
			return err
		}
		if proof.ConfirmsRelease(rec.Workspace != nil) {
			if err := r.saveStopObservationLocked(rec, proof); err != nil {
				return err
			}
			r.releaseLocked(rec, proof.SessionUsable)
			return nil
		}
		message := "closing the rejected execution did not prove resource release"
		if closeErr != nil {
			message = closeErr.Error()
		}
		issue := executionIssue(rec, p.PhaseCleanup, "cleanup_unproven", message, "执行资源尚未确认释放", nil)
		if err := r.journal.saveIssue(rec, issue); err != nil {
			return err
		}
		r.notify()
		return nil
	})
}
