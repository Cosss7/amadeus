package project

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

const (
	routerAgentID   = "router"
	routerAgentName = "Christina"
)

type RouterAgent struct {
	ID     string                 `json:"id"`
	Name   string                 `json:"name"`
	Config *RouterExecutionConfig `json:"config,omitempty"`
}

type RouterExecutionConfig struct {
	EngineID string          `json:"engineId"`
	Model    string          `json:"model,omitempty"`
	Options  p.EngineOptions `json:"options,omitzero"`
}

func routerAgent(ctx context.Context, q queryer) (RouterAgent, error) {
	router := RouterAgent{ID: routerAgentID, Name: routerAgentName}
	var config []byte
	err := q.QueryRowContext(ctx, "select body from router_agent where singleton=1").Scan(&config)
	if errors.Is(err, sql.ErrNoRows) {
		return router, nil
	}
	if err == nil {
		err = json.Unmarshal(config, &router.Config)
	}
	return router, err
}

func (s *Service) RequireRouterAgent(ctx context.Context) error {
	router, err := routerAgent(ctx, s.db)
	if err != nil {
		return err
	}
	if router.Config == nil {
		return problem("router_agent_required", "请先为 Christina 注册执行 Agent")
	}
	return nil
}

func (s *Service) SetRouterAgent(ctx context.Context, config RouterExecutionConfig) (RouterAgent, error) {
	config.EngineID = strings.TrimSpace(config.EngineID)
	config.Model = strings.TrimSpace(config.Model)
	var router RouterAgent
	err := s.change(ctx, func(tx *sql.Tx) error {
		var err error
		router, err = routerAgent(ctx, tx)
		if err != nil {
			return err
		}
		if router.Config != nil && *router.Config == config {
			return nil
		}
		registration, ok := s.engines.RouterRegistration(config.EngineID)
		if !ok {
			return problem("invalid_argument", "Christina 不支持此引擎")
		}
		if err := s.requireLocalEngine(config.EngineID); err != nil {
			return err
		}
		if err := registration.ValidateRouterRegistration(config.Model, config.Options); err != nil {
			return problem("invalid_argument", err.Error())
		}
		var busy bool
		if err := tx.QueryRowContext(ctx, `select exists(select 1 from work
 join session on session.id=work.session_id
 where session.project_id is not null and (work.state in ('queued','dispatching','running','correcting','unknown','awaiting_post')
 or exists(select 1 from execution_run where execution_run.work_id=work.id and (capacity_held=1 or thread_held=1))))`).Scan(&busy); err != nil {
			return err
		}
		if busy {
			return problem("conflict", "Christina 还有待完成的工作，请结束这些工作后更改执行配置")
		}
		if _, err := tx.ExecContext(ctx, "delete from router_project_session"); err != nil {
			return err
		}
		if err := save(ctx, tx, `insert into router_agent(singleton,body) values(1,?)
 on conflict(singleton) do update set body=excluded.body`, config); err != nil {
			return err
		}
		router.Config = &config
		return nil
	})
	return router, err
}

func routerSession(ctx context.Context, tx *sql.Tx, projectID string, router RouterAgent) (Session, error) {
	sessions, err := many[Session](ctx, tx, `select session.body from router_project_session
 join session on session.id=router_project_session.session_id where router_project_session.project_id=?`, projectID)
	if err != nil {
		return Session{}, err
	}
	if len(sessions) != 0 {
		return sessions[0], nil
	}
	session := Session{ID: id("session"), ProjectID: projectID, RouterConfig: router.Config, CreatedAt: now()}
	if err := save(ctx, tx, "insert into session(id,project_id,body) values(?,?,?)", session, session.ID, projectID); err != nil {
		return Session{}, err
	}
	_, err = tx.ExecContext(ctx, "insert into router_project_session(project_id,session_id) values(?,?)", projectID, session.ID)
	return session, err
}
