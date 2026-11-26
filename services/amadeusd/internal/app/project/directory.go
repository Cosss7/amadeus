package project

import (
	"context"
	"database/sql"
	"encoding/json"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

type ProjectDirectory struct {
	Path         string     `json:"path"`
	CommandID    string     `json:"commandId"`
	State        string     `json:"state"`
	ResolvedPath string     `json:"resolvedPath,omitempty"`
	Failure      *p.Failure `json:"failure,omitempty"`
}

func (location ProjectLocation) Directory() ProjectDirectory {
	return ProjectDirectory{
		Path: location.Path, CommandID: location.CommandID, State: location.State,
		ResolvedPath: location.ResolvedPath, Failure: location.Failure,
	}
}

type ProjectWithDirectory struct {
	Project
	Directory *ProjectDirectory `json:"directory,omitempty"`
}

type Directory struct {
	Projects []ProjectWithDirectory
	Agents   []RegisteredAgent
	Nodes    []NodeIdentity
	Router   RouterAgent
}

func (s *Service) Directory(ctx context.Context, nodeID string) (Directory, error) {
	user, err := requestUser(ctx)
	if err != nil {
		return Directory{}, err
	}
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return Directory{}, err
	}
	defer tx.Rollback()
	projects, err := projectsWithDirectory(ctx, tx, user.ID, nodeID)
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
	router, err := routerAgent(ctx, tx, user.ID)
	if err != nil {
		return Directory{}, err
	}
	return Directory{Projects: projects, Agents: agents, Nodes: nodes, Router: router}, tx.Commit()
}

func projectsWithDirectory(ctx context.Context, q queryer, userID, nodeID string) ([]ProjectWithDirectory, error) {
	rows, err := q.QueryContext(ctx, `
select project.body, attempt.body from project
left join project_directory location on location.project_id=project.id and location.node_id=?
left join project_directory_attempt attempt on attempt.command_id=location.command_id
where project.creator_id=? order by project.rowid`, nodeID, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []ProjectWithDirectory{}
	for rows.Next() {
		var item ProjectWithDirectory
		var body, locationBody []byte
		if err := rows.Scan(&body, &locationBody); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(body, &item.Project); err != nil {
			return nil, err
		}
		if locationBody != nil {
			var location ProjectLocation
			if err := json.Unmarshal(locationBody, &location); err != nil {
				return nil, err
			}
			directory := location.Directory()
			item.Directory = &directory
		}
		result = append(result, item)
	}
	return result, rows.Err()
}
