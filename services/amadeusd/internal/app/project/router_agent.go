package project

import (
	"context"
	"database/sql"
	"errors"
	"strings"
)

const routerAgentName = "Christina"

type RouterAgent struct {
	ID                string `json:"id"`
	Name              string `json:"name"`
	RegisteredAgentID string `json:"registeredAgentId,omitempty"`
}

func routerAgent(ctx context.Context, q queryer, userID string) (RouterAgent, error) {
	router := RouterAgent{ID: "router-" + userID, Name: routerAgentName}
	err := q.QueryRowContext(ctx, "select registered_agent_id from router_agent where owner_id=?", userID).Scan(&router.RegisteredAgentID)
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return router, err
}

func (s *Service) RequireRouterAgent(ctx context.Context) error {
	user, err := requestUser(ctx)
	if err != nil {
		return err
	}
	router, err := routerAgent(ctx, s.db, user.ID)
	if err != nil {
		return err
	}
	if router.RegisteredAgentID == "" {
		return problem("router_agent_required", "请先为 Christina 选择执行 Agent")
	}
	return nil
}

func (s *Service) SetRouterAgent(ctx context.Context, registeredAgentID string) (RouterAgent, error) {
	user, err := requestUser(ctx)
	if err != nil {
		return RouterAgent{}, err
	}
	var router RouterAgent
	err = s.change(ctx, func(tx *sql.Tx) error {
		var err error
		router, err = routerAgent(ctx, tx, user.ID)
		if err != nil {
			return err
		}
		agent, err := one[RegisteredAgent](ctx, tx, "select body from registered_agent where id=? and owner_id=?", strings.TrimSpace(registeredAgentID), user.ID)
		if err != nil {
			return err
		}
		if router.RegisteredAgentID == agent.ID {
			return nil
		}
		var busy bool
		if err := tx.QueryRowContext(ctx, `select exists(select 1 from work
 join session on session.id=work.session_id join project on project.id=session.project_id
 where project.creator_id=? and (work.state in ('queued','dispatching','running','correcting','unknown','awaiting_post')
 or exists(select 1 from execution_run where execution_run.work_id=work.id and (node_held=1 or thread_held=1))))`, user.ID).Scan(&busy); err != nil {
			return err
		}
		if busy {
			return problem("conflict", "Christina 还有待完成的工作，请结束这些工作后更换执行 Agent")
		}
		if _, err := tx.ExecContext(ctx, `delete from router_project_session where project_id in (select id from project where creator_id=?)`, user.ID); err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `insert into router_agent(owner_id,registered_agent_id) values(?,?)
 on conflict(owner_id) do update set registered_agent_id=excluded.registered_agent_id`, user.ID, agent.ID)
		if err == nil {
			router.RegisteredAgentID = agent.ID
		}
		return err
	})
	return router, err
}

func routerSession(ctx context.Context, tx *sql.Tx, projectID, registeredAgentID string) (Session, error) {
	sessions, err := many[Session](ctx, tx, `select session.body from router_project_session
 join session on session.id=router_project_session.session_id where router_project_session.project_id=?`, projectID)
	if err != nil {
		return Session{}, err
	}
	if len(sessions) != 0 {
		return sessions[0], nil
	}
	agent, err := one[RegisteredAgent](ctx, tx, "select body from registered_agent where id=?", registeredAgentID)
	if err != nil {
		return Session{}, err
	}
	session := Session{ID: id("session"), ProjectID: projectID, RegisteredAgentID: agent.ID, NodeID: agent.NodeID, CreatedAt: now()}
	if err := save(ctx, tx, "insert into session(id,project_id,registered_agent_id,body) values(?,?,?,?)", session, session.ID, projectID, agent.ID); err != nil {
		return Session{}, err
	}
	_, err = tx.ExecContext(ctx, "insert into router_project_session(project_id,session_id) values(?,?)", projectID, session.ID)
	return session, err
}
