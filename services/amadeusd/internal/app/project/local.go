package project

import (
	"context"
	"database/sql"
)

type User struct {
	ID          string `json:"userId"`
	DisplayName string `json:"displayName"`
}

// LocalIdentity ensures local requests use a persistent author identity.
func (s *Service) LocalIdentity(ctx context.Context) (User, error) {
	user := User{ID: "local-user", DisplayName: "你"}
	err := s.change(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `insert into local_identity(id,display_name)
 values(?,?) on conflict(id) do nothing`, user.ID, user.DisplayName)
		return err
	})
	return user, err
}
