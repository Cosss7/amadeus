package project

import (
	"context"
	"database/sql"
	"encoding/json"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func setCanStop(ctx context.Context, q queryer, work *Work) error {
	work.CanStop = false
	if work.StopID != "" {
		return nil
	}
	var held int
	if err := q.QueryRowContext(ctx, "select count(*) from execution_run where work_id=? and (node_held=1 or thread_held=1)", work.ID).Scan(&held); err != nil {
		return err
	}
	work.CanStop = held != 0
	return nil
}

func saveWorkStop(ctx context.Context, tx *sql.Tx, stop WorkStop) error {
	body, err := json.Marshal(stop)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, "update work_stop set state=?,body=? where id=?", stop.State, string(body), stop.ID)
	return err
}

func (s *Service) PendingStops(ctx context.Context, nodeID string) ([]WorkStop, error) {
	return many[WorkStop](ctx, s.db, "select body from work_stop where node_id=? and state<>'confirmed' order by rowid", nodeID)
}

func (s *Service) MarkStopDispatched(ctx context.Context, stopID string) (bool, error) {
	ready := false
	err := s.change(ctx, func(tx *sql.Tx) error {
		stop, err := one[WorkStop](ctx, tx, "select body from work_stop where id=?", stopID)
		if err != nil {
			return err
		}
		if stop.State == "confirmed" {
			return nil
		}
		if !stop.Sent {
			stop.Sent, stop.State = true, "sent"
			if err := saveWorkStop(ctx, tx, stop); err != nil {
				return err
			}
		}
		ready = true
		return nil
	})
	return ready, err
}

func (s *Service) StopWork(ctx context.Context, threadID, workID string) (Work, error) {
	var work Work
	err := s.change(ctx, func(tx *sql.Tx) error {
		var err error
		work, err = workForInitiator(ctx, tx, threadID, workID)
		if err != nil {
			return err
		}
		if work.StopID != "" {
			return nil
		}
		stopped, err := requestWorkStop(ctx, tx, &work, "用户停止本轮工作")
		if err != nil {
			return err
		}
		if !stopped {
			if work.State == "queued" {
				return problem("conflict", "工作仍在排队，请取消该排队项")
			}
			return nil
		}
		return saveWork(ctx, tx, work)
	})
	if err != nil {
		return Work{}, err
	}
	return work, nil
}

func requestWorkStop(ctx context.Context, tx *sql.Tx, work *Work, reason string) (bool, error) {
	runs, err := many[Run](ctx, tx, "select body from execution_run where work_id=? order by rowid desc limit 1", work.ID)
	if err != nil {
		return false, err
	}
	if len(runs) == 0 || !runs[0].NodeHeld && !runs[0].ThreadHeld {
		return false, nil
	}
	run := runs[0]
	stop := WorkStop{ID: id("stop"), WorkID: work.ID, RunID: run.ID, ThreadID: work.ThreadID, State: "pending", CreatedAt: now()}
	stop.Request = p.Cancel{CommandID: stop.ID, Execution: run.Dispatch.Execution, InstanceID: run.InstanceID, Reason: reason}
	if err := stop.Request.Validate(); err != nil {
		return false, err
	}
	work.StopID, work.PendingFeedbackFor = stop.ID, ""
	if !run.Sent {
		run.NodeHeld = false
	}
	if err := save(ctx, tx, "insert into work_stop(id,work_id,run_id,node_id,state,body) values(?,?,?,?,?,?)", stop, stop.ID, work.ID, run.ID, run.Dispatch.Execution.NodeID, stop.State); err != nil {
		return false, err
	}
	if err := projectStoppedWork(ctx, tx, &run, work); err != nil {
		return false, err
	}
	projectWorkDiagnostic(run, work)
	return true, saveRun(ctx, tx, run)
}

// A stop request does not settle the activity. Only persisted release evidence
// (or an unsent reservation) can release the shared workspace and node capacity.
func projectStoppedWork(ctx context.Context, tx *sql.Tx, run *Run, work *Work) error {
	if work.StopID == "" {
		return nil
	}
	stop, err := one[WorkStop](ctx, tx, "select body from work_stop where id=?", work.StopID)
	if err != nil {
		return err
	}
	if stop.RunID != run.ID {
		return nil
	}
	work.PendingFeedbackFor = ""
	if run.cleanupConfirmsRelease() {
		run.NodeHeld = false
	}
	if run.NodeHeld {
		run.State, work.State = "stopping", "stopping"
		return nil
	}
	run.ThreadHeld, run.NeedsReconcile = false, false
	stop.State = "confirmed"
	run.State, work.State, work.Failure = "cancelled", "cancelled", nil
	if run.Result != nil && run.Result.State == p.Completed && run.FinalPostID != "" {
		run.State, work.State = "completed", "completed"
	} else if run.Result != nil && run.Result.State == p.Failed {
		run.State, work.State, work.Failure = "failed", "failed", publicExecutionFailure("execute", run.Result.Failure)
	} else if run.Rejected && run.Result == nil {
		run.State, work.State, work.Failure = "failed", "failed", publicExecutionFailure(run.Receipt.Phase, run.Failure)
	}
	return saveWorkStop(ctx, tx, stop)
}

func acceptStopReceiptTx(ctx context.Context, tx *sql.Tx, nodeID, messageID, key string, encoded []byte, stop WorkStop, receipt *p.Receipt) error {
	if !stop.Sent || stop.Request.Execution != receipt.Execution || receipt.Execution.NodeID != nodeID {
		return problem("conflict", "停止回执与原停止命令不匹配")
	}
	run, err := one[Run](ctx, tx, "select body from execution_run where id=?", stop.RunID)
	if err != nil {
		return err
	}
	if receipt.InstanceID != "" && (stop.Request.InstanceID != "" && stop.Request.InstanceID != receipt.InstanceID || run.InstanceID != "" && run.InstanceID != receipt.InstanceID) {
		return problem("conflict", "停止回执改变执行实例")
	}
	if receipt.InstanceID != "" && stop.Receipt != nil && stop.Receipt.InstanceID != "" && stop.Receipt.InstanceID != receipt.InstanceID {
		return problem("conflict", "停止命令的目标实例已改变")
	}
	seen, err := storeFact(ctx, tx, nodeID, messageID, key, encoded)
	if err != nil || seen {
		return err
	}
	if receipt.Handle != nil {
		session, err := one[Session](ctx, tx, "select body from session where id=?", receipt.Execution.SessionID)
		if err != nil {
			return err
		}
		if err := bindHandle(&session, run, receipt.Handle); err != nil {
			return err
		}
		run.NativeObserved, session.MayExist = true, true
		if err := saveSession(ctx, tx, session); err != nil {
			return err
		}
	}
	if stop.State != "confirmed" {
		stop.Receipt, stop.Failure = receipt, receipt.Failure
		stop.State = string(receipt.Admission)
		if receipt.Failure != nil {
			run.recordIssue(p.PhaseStop, *receipt.Failure)
		}
	}
	run.recordCleanup(receipt.Stop, 0)
	if err := saveWorkStop(ctx, tx, stop); err != nil {
		return err
	}
	work, err := one[Work](ctx, tx, "select body from work where id=?", run.WorkID)
	if err != nil {
		return err
	}
	if err := updateResultWork(ctx, tx, &run, &work); err != nil {
		return err
	}
	if err := saveRun(ctx, tx, run); err != nil {
		return err
	}
	return saveRunWork(ctx, tx, run, work)
}

func (run *Run) cleanupConfirmsRelease() bool {
	return run.Cleanup.ConfirmsRelease(run.Dispatch.Workspace != nil)
}

// Stronger evidence can arrive in an unsequenced receipt. A weaker observation
// must never erase an established activity stop or instance release.
func (run *Run) recordCleanup(proof *p.StopEvidence, seq uint64) {
	if proof == nil {
		return
	}
	previous, incoming := cleanupStrength(run.Cleanup), cleanupStrength(proof)
	if incoming < previous || incoming == previous && run.Cleanup != nil && (seq == 0 || seq < run.CleanupSeq) {
		return
	}
	run.Cleanup, run.CleanupSeq = proof, max(run.CleanupSeq, seq)
}

func cleanupStrength(proof *p.StopEvidence) int {
	switch {
	case proof.ConfirmsRelease(true):
		return 2
	case proof.ConfirmsRelease(false):
		return 1
	default:
		return 0
	}
}

func acceptSessionNotCreated(ctx context.Context, tx *sql.Tx, run Run, session *Session) error {
	if run.NativeObserved || run.InputAccepted || run.Started || run.Dispatch.Resume != nil || run.SessionMayExistBefore || session.Handle != nil {
		return problem("conflict", "已有原生会话证据，不能声明未创建")
	}
	previous, err := many[Run](ctx, tx, "select body from execution_run where session_id=? and id<>?", session.ID, run.ID)
	if err != nil {
		return err
	}
	for _, earlier := range previous {
		if earlier.NativeObserved || earlier.InputAccepted || earlier.Started || earlier.Dispatch.Resume != nil || earlier.SessionMayExistBefore || earlier.Sent && !sessionNotCreated(earlier) {
			return problem("conflict", "历史工作会话仍可能存在")
		}
	}
	var latest string
	if err := tx.QueryRowContext(ctx, "select id from execution_run where session_id=? order by rowid desc limit 1", session.ID).Scan(&latest); err != nil {
		return err
	}
	if latest == run.ID {
		session.MayExist = false
	}
	return nil
}
