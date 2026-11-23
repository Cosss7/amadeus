package project

import (
	"context"
	"database/sql"
	"errors"
	"strings"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

type feedbackInput struct {
	RunID       string `json:"runId"`
	Code        string `json:"code"`
	Message     string `json:"message"`
	Instruction string `json:"instruction"`
}

func failCorrection(ctx context.Context, tx *sql.Tx, work *Work) error {
	owners, err := many[Run](ctx, tx, "select body from execution_run where thread_id=? and thread_held=1", work.ThreadID)
	if err != nil {
		return err
	}
	for _, owner := range owners {
		if owner.NodeHeld {
			return problem("conflict", "原工作资源尚未释放")
		}
		owner.State, owner.Failure, owner.ThreadHeld = "failed", work.Failure, false
		if err := saveRun(ctx, tx, owner); err != nil {
			return err
		}
	}
	work.PendingFeedbackFor = ""
	return nil
}

func releaseThreadOwner(ctx context.Context, tx *sql.Tx, threadID string) error {
	owners, err := many[Run](ctx, tx, "select body from execution_run where thread_id=? and thread_held=1", threadID)
	if err != nil {
		return err
	}
	for _, owner := range owners {
		if owner.NodeHeld {
			return problem("conflict", "原工作执行资源尚未释放")
		}
		owner.ThreadHeld = false
		if err := saveRun(ctx, tx, owner); err != nil {
			return err
		}
	}
	return nil
}

// Native result, publication decision and spawned work share one transaction.
// A database failure leaves the original result unacknowledged for redelivery.
func publishFinalResult(ctx context.Context, tx *sql.Tx, run *Run, initiatorID string) error {
	if run.Result == nil || run.Result.State != p.Completed || run.FinalPostID != "" || run.PublicationFailure != nil || run.Failure != nil {
		return nil
	}
	if strings.TrimSpace(run.Result.Output) == "" {
		run.Failure = &p.Failure{Code: "missing_final_reply", Message: "引擎已结束，但没有完整最终回复"}
		return nil
	}
	participant, err := one[Participant](ctx, tx, "select body from participant where id=? and thread_id=?", run.Dispatch.Execution.AgentID, run.ThreadID)
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "savepoint result_publication"); err != nil {
		return err
	}
	post, err := publishRunPost(ctx, tx, *run, Author{Kind: "agent", ID: participant.ID, Name: participant.Name}, initiatorID, "final:"+run.ID, run.Result.Output)
	if err != nil {
		var business *Error
		if !errors.As(err, &business) || business.Code != "invalid_argument" && business.Code != "conflict" && business.Code != "forbidden" {
			return err
		}
		if _, rollbackErr := tx.ExecContext(ctx, "rollback to result_publication"); rollbackErr != nil {
			return rollbackErr
		}
		run.PublicationFailure = &p.Failure{Code: business.Code, Message: business.Message}
	} else {
		run.FinalPostID = post.ID
	}
	_, err = tx.ExecContext(ctx, "release result_publication")
	return err
}

func updateResultWork(ctx context.Context, tx *sql.Tx, run *Run, work *Work) error {
	if !work.AccessRevoked {
		if err := publishFinalResult(ctx, tx, run, work.InitiatorID); err != nil {
			return err
		}
	}
	if work.StopID != "" {
		return projectStoppedWork(ctx, tx, run, work)
	}
	if run.Result == nil || work.AccessRevoked {
		return nil
	}
	if run.Cleanup != nil && run.Cleanup.ConfirmsStop() {
		run.NodeHeld = false
	}
	if run.Result.State != p.Completed {
		run.State = string(run.Result.State)
		work.State, work.Failure, work.PendingFeedbackFor = run.State, run.Result.Failure, ""
		if !run.NodeHeld {
			run.ThreadHeld = false
		}
		return nil
	}
	if run.Failure != nil {
		run.State = "failed"
		work.State, work.Failure, work.PendingFeedbackFor = "failed", run.Failure, ""
		if !run.NodeHeld {
			run.ThreadHeld = false
		}
	} else if run.PublicationFailure != nil {
		run.State = "correcting"
		work.State, work.Failure, work.PendingFeedbackFor = "correcting", nil, run.ID
	} else {
		work.PendingFeedbackFor = ""
		if run.NodeHeld {
			run.State, work.State = "awaiting_post", "awaiting_post"
		} else {
			run.State, work.State = "completed", "completed"
			run.ThreadHeld = false
		}
	}
	return nil
}
