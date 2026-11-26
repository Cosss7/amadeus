package project

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"encoding/json/jsontext"
	"errors"
	"maps"
	"strings"
)

const routerAgentName = "Christina"

type RouterAgent struct {
	ID     string                 `json:"id"`
	Name   string                 `json:"name"`
	Config *RouterExecutionConfig `json:"config,omitempty"`
	nodeID string
}

type RouterExecutionConfig struct {
	EngineID string                     `json:"engineId"`
	Model    string                     `json:"model,omitempty"`
	Options  map[string]json.RawMessage `json:"options,omitempty"`
}

func routerAgent(ctx context.Context, q queryer, userID string) (RouterAgent, error) {
	router := RouterAgent{ID: "router-" + userID, Name: routerAgentName}
	var config []byte
	err := q.QueryRowContext(ctx, "select node_id,body from router_agent where owner_id=?", userID).Scan(&router.nodeID, &config)
	if errors.Is(err, sql.ErrNoRows) {
		return router, nil
	}
	if err == nil {
		err = json.Unmarshal(config, &router.Config)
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
	if router.Config == nil {
		return problem("router_agent_required", "请先为 Christina 注册执行 Agent")
	}
	return nil
}

func (s *Service) SetRouterAgent(ctx context.Context, config RouterExecutionConfig, nodeID string) (RouterAgent, error) {
	user, err := requestUser(ctx)
	if err != nil {
		return RouterAgent{}, err
	}
	config.EngineID = strings.TrimSpace(config.EngineID)
	config.Model = strings.TrimSpace(config.Model)
	if len(config.Options) == 0 {
		config.Options = nil
	}
	registration, ok := s.engines.RouterRegistration(config.EngineID)
	if !ok {
		return RouterAgent{}, problem("invalid_argument", "Christina 不支持此引擎")
	}
	if err := registration.ValidateRouterRegistration(config.Model, config.Options); err != nil {
		return RouterAgent{}, problem("invalid_argument", err.Error())
	}
	var router RouterAgent
	err = s.change(ctx, func(tx *sql.Tx) error {
		var err error
		router, err = routerAgent(ctx, tx, user.ID)
		if err != nil {
			return err
		}
		if err := requireOwnedNode(ctx, tx, user.ID, nodeID); err != nil {
			return err
		}
		if router.nodeID == nodeID && router.Config != nil && router.Config.equal(config) {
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
			return problem("conflict", "Christina 还有待完成的工作，请结束这些工作后更改执行配置")
		}
		if _, err := tx.ExecContext(ctx, `delete from router_project_session where project_id in (select id from project where creator_id=?)`, user.ID); err != nil {
			return err
		}
		if err := save(ctx, tx, `insert into router_agent(owner_id,node_id,body) values(?,?,?)
 on conflict(owner_id) do update set node_id=excluded.node_id,body=excluded.body`, config, user.ID, nodeID); err != nil {
			return err
		}
		router.Config, router.nodeID = &config, nodeID
		return nil
	})
	return router, err
}

func (config RouterExecutionConfig) equal(other RouterExecutionConfig) bool {
	return config.EngineID == other.EngineID && config.Model == other.Model &&
		maps.EqualFunc(config.Options, other.Options, func(a, b json.RawMessage) bool {
			left, right := jsontext.Value(a).Clone(), jsontext.Value(b).Clone()
			orderObjects := jsontext.ReorderRawObjects(true)
			return left.Format(orderObjects) == nil && right.Format(orderObjects) == nil && bytes.Equal(left, right)
		})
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
	session := Session{ID: id("session"), ProjectID: projectID, RouterConfig: router.Config, NodeID: router.nodeID, CreatedAt: now()}
	if err := save(ctx, tx, "insert into session(id,project_id,body) values(?,?,?)", session, session.ID, projectID); err != nil {
		return Session{}, err
	}
	_, err = tx.ExecContext(ctx, "insert into router_project_session(project_id,session_id) values(?,?)", projectID, session.ID)
	return session, err
}
