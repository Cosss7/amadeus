package project

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

// AcceptPendingResult applies the result already held by Runtime and clears
// its pending entry in the publication transaction.
func (s *Service) AcceptPendingResult(ctx context.Context, nodeID, messageID string, pending p.LocalResultReady) error {
	return s.change(ctx, func(tx *sql.Tx) error {
		var commandID string
		var body []byte
		err := tx.QueryRowContext(ctx, `select command.id, command.body from outbox
			join command on command.id=outbox.result_command_id where outbox.id=?`, messageID).Scan(&commandID, &body)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		var record struct {
			Result *p.Result `json:"result"`
		}
		if err := json.Unmarshal(body, &record); err != nil {
			return err
		}
		if commandID != pending.CommandID || record.Result == nil || record.Result.CommandID != commandID {
			return problem("conflict", "待处理结果与执行账本不匹配")
		}
		if err := acceptExecutionFactTx(ctx, tx, nodeID, messageID, record.Result); err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, "delete from outbox where id=?", messageID)
		return err
	})
}
