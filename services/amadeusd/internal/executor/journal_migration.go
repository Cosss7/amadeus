package executor

import (
	"database/sql"
	"encoding/json"
	"fmt"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

// This format belongs to the previous execution journal.
const legacyCommandFrameVersion = 9

type legacyCommandFrame struct {
	Version int             `json:"version"`
	ID      string          `json:"id"`
	Type    string          `json:"type"`
	Payload json.RawMessage `json:"payload"`
}

func migrateCommandRecords(tx *sql.Tx) error {
	rows, err := tx.Query("select id from command where json_type(body, '$.fingerprint') is not null order by rowid")
	if err != nil {
		return err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return err
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if err := rows.Close(); err != nil {
		return err
	}
	for _, id := range ids {
		if err := migrateCommandRecord(tx, id); err != nil {
			return fmt.Errorf("migrate execution command %q: %w", id, err)
		}
	}
	return nil
}

func migrateCommandRecord(tx *sql.Tx, id string) error {
	var body []byte
	if err := tx.QueryRow("select body from command where id=?", id).Scan(&body); err != nil {
		return err
	}
	var previous struct {
		record
		Fingerprint string `json:"fingerprint"`
	}
	if err := json.Unmarshal(body, &previous); err != nil {
		return err
	}
	if previous.Dispatch != nil || previous.Cancel != nil {
		return fmt.Errorf("record contains both old and current command formats")
	}
	var frame legacyCommandFrame
	if err := json.Unmarshal([]byte(previous.Fingerprint), &frame); err != nil {
		return err
	}
	if frame.Version != legacyCommandFrameVersion || frame.ID != "command" {
		return fmt.Errorf("invalid recorded command frame")
	}
	var command p.Message
	switch frame.Type {
	case "dispatch":
		previous.Dispatch = &p.Dispatch{}
		command = previous.Dispatch
	case "cancel":
		previous.Cancel = &p.Cancel{}
		command = previous.Cancel
	default:
		return fmt.Errorf("unexpected command type %q", frame.Type)
	}
	// This is a stored command. The current storage types can ignore retired fields.
	if err := json.Unmarshal(frame.Payload, command); err != nil {
		return err
	}
	if err := command.Validate(); err != nil {
		return err
	}
	if err := previous.record.validateCommand(id); err != nil {
		return err
	}
	updated, err := json.Marshal(previous.record)
	if err != nil {
		return err
	}
	_, err = tx.Exec("update command set body=? where id=?", updated, id)
	return err
}
