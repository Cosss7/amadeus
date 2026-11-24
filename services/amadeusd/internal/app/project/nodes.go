package project

import (
	"context"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func (s *Service) ValidateNodeRegistration(ctx context.Context, registration p.Register) error {
	if err := registration.Validate(); err != nil {
		return err
	}
	var exists bool
	if err := s.db.QueryRowContext(ctx, "select exists(select 1 from node_identity where id=?)", registration.NodeID).Scan(&exists); err != nil {
		return err
	}
	if !exists {
		return problem("not_found", "节点尚未登记")
	}
	return nil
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
