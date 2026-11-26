package executor

import (
	"context"
	"errors"
	"fmt"
	"log"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/workspace"
)

// ErrUnpersistedFacts means shutdown exhausted its drain window before an
// already observed execution or cleanup fact could be durably saved.
var ErrUnpersistedFacts = errors.New("execution facts remain unpersisted")

const factDrainTimeout = 3 * time.Second

// The collector owns one native terminal through all persistence phases. Cleanup
// is shared with shutdown so a database retry never repeats external work.
type terminalProgress struct {
	result       *p.Result
	closeStarted bool
	closeDone    chan struct{}
	proof        *p.StopEvidence
	closeError   error
}

func strongerStop(previous, next *p.StopEvidence) *p.StopEvidence {
	if previous.ConfirmsRelease(true) {
		return previous
	}
	if next.ConfirmsRelease(true) {
		return next
	}
	if previous != nil && previous.ConfirmsStop() && (next == nil || !next.ConfirmsStop() || !previous.SessionUsable) {
		return previous
	}
	if next != nil {
		return next
	}
	return previous
}

// Each attempt reads the current journal record while holding r.mu; the wait
// holds neither that lock nor a database transaction. Activity cancellation does
// not cancel this context: shutdown grants pending facts a separate drain window.
func (r *Executor) persistTerminal(phase string, attempt func() error) error {
	delay := 20 * time.Millisecond
	reported := ""
	for {
		if err := attempt(); err != nil {
			if err.Error() != reported {
				log.Printf("persist %s: %v", phase, err)
				reported = err.Error()
			}
			timer := time.NewTimer(delay)
			select {
			case <-r.factContext.Done():
				timer.Stop()
				failure := fmt.Errorf("%w: %s: %v", ErrUnpersistedFacts, phase, err)
				r.mu.Lock()
				r.factError = errors.Join(r.factError, failure)
				r.mu.Unlock()
				return failure
			case <-timer.C:
			}
			delay = min(delay*2, 250*time.Millisecond)
			continue
		}
		return nil
	}
}

func (r *Executor) closeTerminal(ctx context.Context, session engine.Session, progress *terminalProgress) (*p.StopEvidence, error) {
	r.mu.Lock()
	if progress.closeStarted {
		done := progress.closeDone
		r.mu.Unlock()
		select {
		case <-done:
			r.mu.Lock()
			proof, err := progress.proof, progress.closeError
			r.mu.Unlock()
			return proof, err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	progress.closeStarted, progress.closeDone = true, make(chan struct{})
	r.mu.Unlock()
	proof, err := session.Close(ctx)
	if proof.Mode == "" {
		proof.Mode, proof.Root, proof.Workload = p.InterruptProcess, p.ExitUnproven, p.ExitUnproven
	}
	if err != nil {
		proof.Detail = err.Error()
	}
	r.mu.Lock()
	progress.proof, progress.closeError = &proof, err
	close(progress.closeDone)
	r.mu.Unlock()
	return &proof, err
}

func (r *Executor) collectTerminal(session *liveSession, result *p.Result) error {
	if err := result.Validate(); err != nil {
		log.Printf("invalid engine terminal: %v", err)
		return nil
	}
	progress := &terminalProgress{result: result}
	var retryCleanup bool
	defer func() {
		r.mu.Lock()
		if r.terminals[result.CommandID] == progress {
			delete(r.terminals, result.CommandID)
			if retryCleanup && !r.closed && r.active[result.CommandID] && r.sessions[result.Execution.SessionID] == session {
				r.wg.Add(1)
				go func() {
					defer r.wg.Done()
					r.retrySessionCleanup(result, session)
				}()
			}
		}
		r.mu.Unlock()
	}()
	var rec record
	ignored := false
	if err := r.persistTerminal("terminal checkpoint", func() error {
		r.mu.Lock()
		defer r.mu.Unlock()
		current, exists, err := r.journal.get(result.CommandID)
		if err != nil {
			return err
		}
		if !exists || current.Result != nil || result.Execution != current.Execution || result.InstanceID != session.Info().InstanceID || current.Receipt.InstanceID != "" && current.Receipt.InstanceID != result.InstanceID || result.Seq <= current.LastSeq {
			ignored = true
			return nil
		}
		if pending := r.terminals[result.CommandID]; pending != nil && pending != progress {
			ignored = true
			return nil
		}
		r.terminals[result.CommandID] = progress
		if current.ObservedResult == nil {
			current.ObservedResult = result
			if !(current.CancelRequested && current.Cleanup.ConfirmsRelease(current.Workspace != nil)) {
				current.Stage = "collecting_delivery"
			}
			if err := r.journal.put(current); err != nil {
				return err
			}
		}
		rec = current
		return nil
	}); err != nil || ignored {
		return err
	}
	copy := *result
	r.mu.Lock()
	keepSession := rec.Workspace == nil && result.State == p.Cancelled && result.Stop != nil && result.Stop.SessionUsable && len(r.sessions) <= r.config.MaxConcurrent
	r.mu.Unlock()
	proof := strongerStop(rec.Cleanup, result.Stop)
	var closeErr error
	if !keepSession && !proof.ConfirmsRelease(true) {
		closeContext, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		proof, closeErr = r.closeTerminal(closeContext, session, progress)
		cancel()
	}
	if proof != nil {
		if err := r.persistTerminal("terminal cleanup", func() error {
			r.mu.Lock()
			defer r.mu.Unlock()
			current, exists, err := r.journal.get(result.CommandID)
			if err != nil || !exists {
				return err
			}
			current.Cleanup = strongerStop(current.Cleanup, proof)
			if !(current.CancelRequested && current.Cleanup.ConfirmsRelease(current.Workspace != nil)) {
				current.Stage = "snapshotting_delivery"
			}
			if err := r.journal.put(current); err != nil {
				return err
			}
			rec = current
			return nil
		}); err != nil {
			return err
		}
	}
	copy.Stop = strongerStop(copy.Stop, rec.Cleanup)
	if rec.Workspace != nil && rec.Workspace.Ready {
		stable := true
		if err := r.persistTerminal("terminal workspace check", func() error {
			r.mu.Lock()
			defer r.mu.Unlock()
			current, _, err := r.journal.get(result.CommandID)
			if err != nil {
				return err
			}
			stable = r.active[current.CommandID]
			return nil
		}); err != nil {
			return err
		}
		resource := *rec.Workspace
		switch {
		case !stable:
			copy.Delivery = &p.Delivery{WorkspaceID: resource.ID, Repository: resource.Repository, Cwd: resource.Cwd, BaseRevision: resource.BaseRevision, NonGit: resource.NonGit, Artifacts: []p.DeliveryArtifact{}, Diagnostic: "原工作停止后已释放工作区供后续工作使用；未采集可能变化中的交付快照"}
		case copy.Stop.ConfirmsRelease(true):
			snapshotContext, cancel := context.WithTimeout(r.factContext, 45*time.Second)
			copy.Delivery = workspace.Git(r.config.GitBin).Snapshot(snapshotContext, resource, result.Execution.RunID)
			cancel()
		default:
			copy.Delivery = &p.Delivery{WorkspaceID: resource.ID, Repository: resource.Repository, Cwd: resource.Cwd, BaseRevision: resource.BaseRevision, NonGit: resource.NonGit, Artifacts: []p.DeliveryArtifact{}, Diagnostic: "执行或工具清理尚未确认，未采集交付快照"}
		}
		if frame, err := p.Decode([]byte(rec.Fingerprint)); err == nil {
			if dispatch, ok := frame.Message.(*p.Dispatch); ok {
				copy.Delivery.Repository = dispatch.Config.Cwd
			}
		}
		if encoded, err := p.Encode("delivery-size-check", copy); err == nil && len(encoded) > 4<<20 {
			copy.Delivery.Diff, copy.Delivery.Artifacts = "", []p.DeliveryArtifact{}
			copy.Delivery.Diagnostic += "\n编码后执行消息超过 4 MiB，未附带交付内容；原始文件保留在执行工作区"
		}
	}
	return r.persistTerminal("final execution result", func() error {
		r.mu.Lock()
		defer r.mu.Unlock()
		current, exists, err := r.journal.get(result.CommandID)
		if err != nil || !exists {
			return err
		}
		if current.Result == nil {
			final := copy
			final.Stop = strongerStop(final.Stop, current.Cleanup)
			current.Result, current.LastSeq = &final, result.Seq
			current.ObservedResult = nil
			if result.Handle != nil && current.Handle == nil {
				current.Handle, current.Receipt.Handle = result.Handle, result.Handle
			}
			messages := []p.Message{&final}
			if !final.Stop.ConfirmsRelease(current.Workspace != nil) {
				message := "execution ended before resource release could be proven"
				if closeErr != nil {
					message = closeErr.Error()
				}
				issue := executionIssue(current, p.PhaseCleanup, "cleanup_unproven", message, "执行已结束，工作区清理尚未确认", nil)
				current.Issues = append(current.Issues, issue)
				messages = append(messages, issue)
			}
			if !keepSession && current.Cleanup != nil {
				current.LastSeq++
				messages = append(messages, p.Event{Execution: result.Execution, InstanceID: result.InstanceID, CommandID: result.CommandID, Seq: current.LastSeq, OccurredAt: time.Now().UTC(), Kind: p.StopReported, Stop: current.Cleanup})
			}
			if err := r.journal.put(current, messages...); err != nil {
				return err
			}
		}
		if current.Cleanup.ConfirmsRelease(!keepSession) {
			delete(r.active, result.CommandID)
			if !keepSession {
				if live := r.sessions[result.Execution.SessionID]; live != nil && live.Info().InstanceID == result.InstanceID {
					delete(r.sessions, result.Execution.SessionID)
					delete(r.sessionConfigs, result.Execution.SessionID)
				}
			}
		} else {
			retryCleanup = true
		}
		r.notify()
		return nil
	})
}
