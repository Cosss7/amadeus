package project

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func (s *Service) CreateNode(ctx context.Context, name string) (NodeCredentials, error) {
	var secret [32]byte
	if _, err := rand.Read(secret[:]); err != nil {
		return NodeCredentials{}, err
	}
	credentials := NodeCredentials{NodeID: id("node"), Name: strings.TrimSpace(name), Token: hex.EncodeToString(secret[:])}
	if err := s.EnrollNode(ctx, credentials.NodeID, credentials.Name, credentials.Token); err != nil {
		return NodeCredentials{}, err
	}
	return credentials, nil
}

func (s *Service) EnrollNode(ctx context.Context, nodeID, name, token string) error {
	user, err := requestUser(ctx)
	if err != nil {
		return err
	}
	if name == "" {
		return problem("invalid_argument", "节点名称不能为空")
	}
	digest := sha256.Sum256([]byte(token))
	result, err := s.db.ExecContext(ctx, `insert into node_identity(id,name,owner_id,token_hash)
 values(?,?,?,?) on conflict(id) do nothing`, nodeID, name, user.ID, digest[:])
	if err != nil {
		return err
	}
	inserted, err := result.RowsAffected()
	if err == nil && inserted == 0 {
		return problem("conflict", "节点 ID 已登记")
	}
	return err
}

func (s *Service) AuthenticateNode(ctx context.Context, nodeID, token string) bool {
	var expected []byte
	if err := s.db.QueryRowContext(ctx, "select token_hash from node_identity where id=?", nodeID).Scan(&expected); err != nil {
		return false
	}
	digest := sha256.Sum256([]byte(token))
	return subtle.ConstantTimeCompare(expected, digest[:]) == 1
}

func (s *Service) RegisterNode(ctx context.Context, registration p.Register) error {
	if err := registration.Validate(); err != nil {
		return err
	}
	return s.change(ctx, func(tx *sql.Tx) error {
		var ownerID string
		err := tx.QueryRowContext(ctx, "select owner_id from node_identity where id=?", registration.NodeID).Scan(&ownerID)
		if errors.Is(err, sql.ErrNoRows) {
			return problem("not_found", "节点尚未登记")
		}
		if err != nil {
			return err
		}
		for _, grant := range registration.Projects {
			project, err := loadProject(ctx, tx, grant.ID)
			if err != nil {
				return err
			}
			if project.CreatorID != ownerID || project.NodeID != registration.NodeID || project.Repository != grant.Repository {
				return problem("conflict", "本机项目授权与项目仓库或节点不匹配")
			}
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
	return s.nodeIdentities(ctx, "select id,name from node_identity order by rowid")
}

func (s *Service) OwnedNodeIdentities(ctx context.Context) ([]NodeIdentity, error) {
	user, err := requestUser(ctx)
	if err != nil {
		return nil, err
	}
	return s.nodeIdentities(ctx, "select id,name from node_identity where owner_id=? order by rowid", user.ID)
}

func (s *Service) nodeIdentities(ctx context.Context, query string, args ...any) ([]NodeIdentity, error) {
	values := []NodeIdentity{}
	rows, err := s.db.QueryContext(ctx, query, args...)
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

func (s *Service) RequireOwnedNode(ctx context.Context, nodeID string) error {
	user, err := requestUser(ctx)
	if err != nil {
		return err
	}
	var exists bool
	if err := s.db.QueryRowContext(ctx, "select exists(select 1 from node_identity where id=? and owner_id=?)", nodeID, user.ID).Scan(&exists); err != nil {
		return err
	}
	if !exists {
		return problem("not_found", "执行节点不存在")
	}
	return nil
}
