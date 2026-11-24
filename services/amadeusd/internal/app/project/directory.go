package project

import (
	"context"
	"database/sql"
)

type Directory struct {
	Projects []Project
	Agents   []RegisteredAgent
	Nodes    []NodeIdentity
}

func (s *Service) Directory(ctx context.Context) (Directory, error) {
	user, err := requestUser(ctx)
	if err != nil {
		return Directory{}, err
	}
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return Directory{}, err
	}
	defer tx.Rollback()
	projects, err := projects(ctx, tx, user.ID)
	if err != nil {
		return Directory{}, err
	}
	agents, err := agents(ctx, tx, user.ID)
	if err != nil {
		return Directory{}, err
	}
	nodes, err := ownedNodeIdentities(ctx, tx, user.ID)
	if err != nil {
		return Directory{}, err
	}
	return Directory{Projects: projects, Agents: agents, Nodes: nodes}, tx.Commit()
}
