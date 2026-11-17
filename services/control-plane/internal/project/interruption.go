package project

import (
	"context"
	"database/sql"
)

func (s *Service) CancelQueuedWork(ctx context.Context, threadID, workID string) (Work, error) {
	var work Work
	err := s.change(ctx, func(tx *sql.Tx) error {
		if _, err := one[Thread](ctx, tx, "select body from thread where id=? and owner_id=?", threadID, LocalUser); err != nil {
			return err
		}
		var err error
		work, err = one[Work](ctx, tx, "select body from work where id=? and thread_id=?", workID, threadID)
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
