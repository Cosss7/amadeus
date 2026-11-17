package project

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func (s *Service) EnrollNode(ctx context.Context, nodeID, name, token string, local bool) error {
	if strings.TrimSpace(nodeID) == "" || strings.TrimSpace(name) == "" || len(token) < 32 {
		return problem("invalid_argument", "节点 ID、名称及至少 32 字符的 token 为必填项")
	}
	digest := sha256.Sum256([]byte(token))
	return s.change(ctx, func(tx *sql.Tx) error {
		var existing []byte
		err := tx.QueryRowContext(ctx, "select token_hash from node_identity where id=?", nodeID).Scan(&existing)
		if err == nil && subtle.ConstantTimeCompare(existing, digest[:]) != 1 {
			return problem("conflict", "节点 ID 已使用不同的 token 登记")
		}
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if local {
			if _, err := tx.ExecContext(ctx, "update node_identity set is_local=0 where is_local=1 and id!=?", nodeID); err != nil {
				return err
			}
		}
		if err == nil {
			_, err = tx.ExecContext(ctx, "update node_identity set name=?,is_local=case when ? then 1 else is_local end where id=?", name, local, nodeID)
		} else {
			_, err = tx.ExecContext(ctx, "insert into node_identity(id,name,token_hash,is_local) values(?,?,?,?)", nodeID, name, digest[:], local)
		}
		return err
	})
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
		for _, grant := range registration.Projects {
			project, err := one[Project](ctx, tx, "select body from project where id=?", grant.ID)
			if err != nil {
				return err
			}
			if project.NodeID != registration.NodeID || project.Repository != grant.Repository {
				return problem("conflict", "本机项目授权与项目仓库或节点不匹配")
			}
		}
		body, err := json.Marshal(registration)
		if err != nil {
			return err
		}
		result, err := tx.ExecContext(ctx, "update node_identity set name=?,registration=? where id=?", registration.Name, string(body), registration.NodeID)
		if err != nil {
			return err
		}
		changed, err := result.RowsAffected()
		if err != nil {
			return err
		}
		if changed != 1 {
			return problem("not_found", "节点尚未登记")
		}
		return nil
	})
}

func (s *Service) Registrations(ctx context.Context) ([]p.Register, error) {
	return many[p.Register](ctx, s.db, "select registration from node_identity where registration is not null order by rowid")
}

func (s *Service) NodeIdentities(ctx context.Context) ([]NodeIdentity, error) {
	values := []NodeIdentity{}
	rows, err := s.db.QueryContext(ctx, "select id,name,is_local from node_identity order by rowid")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var value NodeIdentity
		if err := rows.Scan(&value.ID, &value.Name, &value.Local); err != nil {
			return nil, err
		}
		values = append(values, value)
	}
	return values, rows.Err()
}

func (s *Service) LocalNodeID(ctx context.Context) (string, error) {
	var nodeID string
	err := s.db.QueryRowContext(ctx, "select id from node_identity where is_local=1").Scan(&nodeID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return nodeID, err
}
