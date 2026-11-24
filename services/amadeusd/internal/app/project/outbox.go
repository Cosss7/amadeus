package project

import (
	"context"
	"database/sql"
)

// acceptOutboxFact applies a fact and removes its pending frame in a single
// transaction. Results and Agent posts settle their own pending records.
func (s *Service) acceptOutboxFact(ctx context.Context, messageID string, apply func(*sql.Tx) error) error {
	return s.change(ctx, func(tx *sql.Tx) error {
		if err := apply(tx); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `delete from outbox where id=? and result_command_id is null
			and not exists(select 1 from agent_post where frame_id=?)`, messageID, messageID)
		return err
	})
}
