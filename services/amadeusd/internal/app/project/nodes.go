package project

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func (s *Service) RegisterNode(ctx context.Context, registration p.Register) error {
	if err := registration.Validate(); err != nil {
		return err
	}
	return s.change(ctx, func(tx *sql.Tx) error {
		var nodeID string
		err := tx.QueryRowContext(ctx, "select id from node_identity where id=?", registration.NodeID).Scan(&nodeID)
		if errors.Is(err, sql.ErrNoRows) {
			return problem("not_found", "节点尚未登记")
		}
		if err != nil {
			return err
		}
		body, err := json.Marshal(registration)
		if err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, "update node_identity set name=?,registration=? where id=?", registration.Name, string(body), registration.NodeID)
		return err
	})
}

func (s *Service) Registrations(ctx context.Context) ([]p.Register, error) {
	return many[p.Register](ctx, s.db, "select registration from node_identity where registration is not null order by rowid")
}

func (s *Service) NodeIdentities(ctx context.Context) ([]NodeIdentity, error) {
	return nodeIdentities(ctx, s.db, "select id,name from node_identity order by rowid")
}

func (s *Service) OwnedNodeIdentities(ctx context.Context) ([]NodeIdentity, error) {
	user, err := requestUser(ctx)
	if err != nil {
		return nil, err
	}
	return ownedNodeIdentities(ctx, s.db, user.ID)
}

func ownedNodeIdentities(ctx context.Context, q queryer, userID string) ([]NodeIdentity, error) {
	return nodeIdentities(ctx, q, "select id,name from node_identity where owner_id=? order by rowid", userID)
}

func nodeIdentities(ctx context.Context, q queryer, query string, args ...any) ([]NodeIdentity, error) {
	values := []NodeIdentity{}
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var value NodeIdentity
		if err := rows.Scan(&value.ID, &value.Name); err != nil {
			return nil, err
		}
		values = append(values, value)
	}
	return values, rows.Err()
}

func (s *Service) onlyOwnedNode(ctx context.Context) (string, error) {
	nodes, err := s.OwnedNodeIdentities(ctx)
	if err != nil {
		return "", err
	}
	if len(nodes) == 1 {
		return nodes[0].ID, nil
	}
	return "", nil
}
