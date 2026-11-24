package project

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"fmt"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func storeFact(ctx context.Context, tx *sql.Tx, nodeID, messageID, key string, body []byte) (bool, error) {
	if messageID != "" {
		var oldKey string
		err := tx.QueryRowContext(ctx, "select fact_key from execution_message where message_id=?", messageID).Scan(&oldKey)
		if err != nil && err != sql.ErrNoRows {
			return false, err
		}
		if err == nil && oldKey != key {
			return false, problem("conflict", "执行消息身份冲突")
		}
	}
	digest := sha256.Sum256(body)
	var previous []byte
	err := tx.QueryRowContext(ctx, "select body_digest from execution_fact where fact_key=?", key).Scan(&previous)
	if err != nil && err != sql.ErrNoRows {
		return false, err
	}
	seen := err == nil
	if seen {
		if !bytes.Equal(previous, digest[:]) {
			return false, problem("conflict", "同一事实身份的内容冲突")
		}
	} else if _, err := tx.ExecContext(ctx, "insert into execution_fact(fact_key,node_id,body_digest) values(?,?,?)", key, nodeID, digest[:]); err != nil {
		return false, err
	}
	if messageID != "" {
		if _, err := tx.ExecContext(ctx, "insert into execution_message(message_id,fact_key) values(?,?) on conflict(message_id) do nothing", messageID, key); err != nil {
			return false, err
		}
	}
	return seen, nil
}

// RecoverLocalRuns runs before local dispatch starts, after the previous
// process has released the database lock. Runtime records the command before
// starting native execution, so only then can absence settle delivery.
func (s *Service) RecoverLocalRuns(ctx context.Context, nodeID string) error {
	return s.change(ctx, func(tx *sql.Tx) error {
		runs, err := many[Run](ctx, tx, `select body from execution_run where node_id=? and node_held=1
			and not exists(select 1 from command where command.id=execution_run.command_id)`, nodeID)
		if err != nil {
			return err
		}
		for _, run := range runs {
			if run.Receipt != nil || run.InstanceID != "" || run.LastSeq != 0 || run.NativeObserved ||
				run.InputAccepted || run.Started || run.Result != nil || run.Cleanup != nil {
				continue
			}
			work, err := one[Work](ctx, tx, "select body from work where id=?", run.WorkID)
			if err != nil {
				return err
			}
			if work.StopID != "" {
				stop, err := one[WorkStop](ctx, tx, "select body from work_stop where id=?", work.StopID)
				if err != nil {
					return err
				}
				if stop.RunID != run.ID || stop.Request.InstanceID != "" || stop.Receipt != nil {
					continue
				}
			}
			if run.Sent {
				session, err := one[Session](ctx, tx, "select body from session where id=?", run.Dispatch.Execution.SessionID)
				if err != nil {
					return err
				}
				if err := clearUnopenedSession(ctx, tx, run, &session); err != nil {
					return err
				}
				if !session.MayExist {
					if err := saveSession(ctx, tx, session); err != nil {
						return err
					}
				}
				run.Sent = false
			}
			run.NodeHeld = false
			if work.StopID != "" {
				if err := projectStoppedWork(ctx, tx, &run, &work); err != nil {
					return err
				}
			} else {
				run.State, run.ThreadHeld, run.NeedsReconcile = "abandoned", run.FeedbackFor != "", false
				work.State, work.Failure = "queued", nil
				if run.FeedbackFor != "" {
					work.State = "correcting"
					work.PendingFeedbackFor = run.FeedbackFor
				}
			}
			if err := saveRun(ctx, tx, run); err != nil {
				return err
			}
			if err := saveRunWork(ctx, tx, run, work); err != nil {
				return err
			}
		}
		return markNodeUncertain(ctx, tx, nodeID)
	})
}

func (s *Service) ApplyReconciliation(ctx context.Context, nodeID, messageID string, response p.ReconcileResponse, currentRequestID string) error {
	if messageID == "" {
		return problem("invalid_argument", "核实消息身份不能为空")
	}
	if err := response.Validate(); err != nil {
		return err
	}
	if response.NodeID != nodeID {
		return problem("conflict", "核实响应属于其他节点")
	}
	body, err := p.Encode("reconciliation", response)
	if err != nil {
		return err
	}
	key := fmt.Sprintf("reconciliation:%x", sha256.Sum256(body))
	return s.acceptOutboxFact(ctx, messageID, func(tx *sql.Tx) error {
		seen, err := storeFact(ctx, tx, nodeID, messageID, key, body)
		if err != nil || seen {
			return err
		}
		for _, observation := range response.Observations {
			run, err := one[Run](ctx, tx, "select body from execution_run where id=?", observation.Execution.RunID)
			if err != nil {
				return err
			}
			if !run.Sent || run.Dispatch.Execution != observation.Execution {
				return problem("conflict", "核实响应没有对应派发")
			}
			if run.InstanceID != "" && observation.InstanceID != "" && run.InstanceID != observation.InstanceID {
				return problem("conflict", "核实响应改变执行实例")
			}
			session, err := one[Session](ctx, tx, "select body from session where id=?", run.Dispatch.Execution.SessionID)
			if err != nil {
				return err
			}
			// A native handle remains evidence after an activity ended. Stale
			// snapshots may not change liveness but can fill a missing binding.
			if err := bindHandle(&session, run, observation.Handle); err != nil {
				return err
			}
			if observation.Handle != nil {
				run.NativeObserved, session.MayExist = true, true
				if err := saveSession(ctx, tx, session); err != nil {
					return err
				}
				if err := saveRun(ctx, tx, run); err != nil {
					return err
				}
			}
			if observation.Result != nil {
				if err := acceptExecutionFactTx(ctx, tx, nodeID, "", observation.Result); err != nil {
					return err
				}
				continue
			}
			if currentRequestID == "" || response.RequestID != currentRequestID {
				continue
			}
			if run.Result != nil || run.Rejected || !run.NodeHeld {
				continue
			}
			if observation.LastSeq < run.LastSeq {
				continue
			}
			work, err := one[Work](ctx, tx, "select body from work where id=?", run.WorkID)
			if err != nil {
				return err
			}
			switch observation.State {
			case "running":
				run.State, run.NeedsReconcile, run.InputAccepted, run.Started = "running", false, true, true
				run.NativeObserved = true
				work.State, work.Failure = "running", nil
			case "queued":
				if run.Started {
					continue
				}
				run.State, run.NeedsReconcile = "accepted", false
				work.State, work.Failure = "dispatching", nil
			case "unknown":
				run.State, run.NeedsReconcile = "unknown", true
				work.State = "unknown"
			}
			if observation.InstanceID != "" {
				run.InstanceID = observation.InstanceID
				session.MayExist = true
			}
			if work.StopID != "" {
				if err := projectStoppedWork(ctx, tx, &run, &work); err != nil {
					return err
				}
			}
			if observation.LastSeq > run.LastSeq {
				run.LastSeq = observation.LastSeq
			}
			if run.InputAccepted && run.BackgroundThrough > session.LastPostSequence {
				session.LastPostSequence = run.BackgroundThrough
			}
			if err := saveSession(ctx, tx, session); err != nil {
				return err
			}
			if err := saveRun(ctx, tx, run); err != nil {
				return err
			}
			if err := saveRunWork(ctx, tx, run, work); err != nil {
				return err
			}
		}
		return nil
	})
}
