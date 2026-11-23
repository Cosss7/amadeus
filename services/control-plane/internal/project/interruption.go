package project

import (
	"context"
	"database/sql"
)

func (s *Service) CancelQueuedWork(ctx context.Context, threadID, workID string) (Work, error) {
	var work Work
	err := s.change(ctx, func(tx *sql.Tx) error {
		var err error
		work, err = workForInitiator(ctx, tx, threadID, workID)
		if err != nil {
			return err
		}
		if work.State == "cancelled" {
			return nil
		}
		if work.State != "queued" {
			return problem("conflict", "工作已经领取或结束，请刷新当前状态")
		}
		var held int
		if err := tx.QueryRowContext(ctx, "select count(*) from execution_run where work_id=? and (node_held=1 or thread_held=1)", work.ID).Scan(&held); err != nil {
			return err
		}
		if held != 0 {
			return problem("conflict", "工作已占用执行位置，请停止当前工作")
		}
		work.State = "cancelled"
		return saveWork(ctx, tx, work)
	})
	if err != nil {
		return Work{}, err
	}
	return work, nil
}

func workForInitiator(ctx context.Context, tx *sql.Tx, threadID, workID string) (Work, error) {
	user, err := requestUser(ctx)
	if err != nil {
		return Work{}, err
	}
	if _, err := memberThread(ctx, tx, threadID, user.ID); err != nil {
		return Work{}, err
	}
	work, err := one[Work](ctx, tx, "select body from work where id=? and thread_id=?", workID, threadID)
	if err == nil && work.InitiatorID != user.ID {
		return Work{}, problem("forbidden", "只有发起人可以取消或停止这项工作")
	}
	return work, err
}

func revokeProjectMemberWork(ctx context.Context, tx *sql.Tx, projectID, userID string) error {
	works, err := many[Work](ctx, tx, `select work.body from work join thread on thread.id=work.thread_id
 where thread.project_id=? and thread.owner_id=?`, projectID, userID)
	if err != nil {
		return err
	}
	for _, work := range works {
		if work.AccessRevoked {
			continue
		}
		work.AccessRevoked = true
		if work.StopID == "" {
			stopped, err := requestWorkStop(ctx, tx, &work, "项目成员权限已撤销")
			if err != nil {
				return err
			}
			if !stopped && work.State == "queued" {
				work.State = "cancelled"
			}
		}
		if err := saveWork(ctx, tx, work); err != nil {
			return err
		}
	}
	return nil
}
