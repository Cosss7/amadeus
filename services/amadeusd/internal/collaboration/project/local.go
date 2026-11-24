package project

import (
	"context"
	"database/sql"
)

type User struct {
	ID          string `json:"userId"`
	DisplayName string `json:"displayName"`
}

// LocalIdentity binds local requests and the executor to their persistent
// author and execution identities without requiring account or node enrollment.
func (s *Service) LocalIdentity(ctx context.Context, nodeID string) (User, error) {
	user := User{ID: "local-user", DisplayName: "你"}
	err := s.change(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `insert into local_identity(id,display_name)
 values(?,?) on conflict(id) do nothing`, user.ID, user.DisplayName); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `insert into node_identity(id,name,owner_id)
 values(?,?,?) on conflict(id) do nothing`, nodeID, "本机", user.ID)
		return err
	})
	return user, err
}
