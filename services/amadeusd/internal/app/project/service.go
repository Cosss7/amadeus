package project

import (
	"context"
	"database/sql"
	"errors"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter"
)

var agentName = regexp.MustCompile(`^[\p{L}\p{N}_-]+$`)

func agentRegistrationError(err error, unsupported string) error {
	switch {
	case errors.Is(err, adapter.ErrUnsupported):
		return problem("invalid_argument", unsupported)
	case errors.Is(err, adapter.ErrUnavailable):
		return problem("engine_unavailable", err.Error())
	default:
		return problem("invalid_argument", err.Error())
	}
}

func (s *Service) CreateAgent(ctx context.Context, input AgentInput) (RegisteredAgent, error) {
	a := RegisteredAgent{ID: id("agent"), Name: strings.TrimSpace(input.Name), EngineID: strings.TrimSpace(input.EngineID), Model: strings.TrimSpace(input.Model), Options: input.Options, CreatedAt: now()}
	if a.Name == "" || !agentName.MatchString(a.Name) || utf8.RuneCountInString(a.Name) > 64 {
		return a, problem("invalid_argument", "注册名须为 1～64 个字母、数字、下划线或连字符")
	}
	if err := s.catalog.ValidateRegistration(a.EngineID, adapter.WorkerRegistration, a.Model, a.Options); err != nil {
		return a, agentRegistrationError(err, "不支持的引擎")
	}
	err := s.change(ctx, func(tx *sql.Tx) error {
		var count int
		if err := tx.QueryRowContext(ctx, "select count(*) from registered_agent where name=?", a.Name).Scan(&count); err != nil {
			return err
		}
		if count != 0 {
			return problem("conflict", "注册名已被占用")
		}
		return save(ctx, tx, "insert into registered_agent(id,name,body) values(?,?,?)", a, a.ID, a.Name)
	})
	return a, err
}

func (s *Service) Agents(ctx context.Context) ([]RegisteredAgent, error) {
	return agents(ctx, s.db)
}

func agents(ctx context.Context, q queryer) ([]RegisteredAgent, error) {
	return many[RegisteredAgent](ctx, q, "select body from registered_agent order by rowid")
}

func (s *Service) CreateProject(ctx context.Context, input ProjectInput) (Project, error) {
	p := Project{ID: id("project"), Name: strings.TrimSpace(input.Name), CreatedAt: now()}
	if p.Name == "" {
		return p, problem("invalid_argument", "项目名称不能为空")
	}
	path, err := normalizeProjectPath(input.Path)
	if err != nil {
		return p, err
	}
	err = s.change(ctx, func(tx *sql.Tx) error {
		if err := save(ctx, tx, "insert into project(id,name,body) values(?,?,?)", p, p.ID, p.Name); err != nil {
			return err
		}
		_, err := queueProjectLocation(ctx, tx, p.ID, path)
		return err
	})
	return p, err
}

func (s *Service) Projects(ctx context.Context) ([]Project, error) {
	return many[Project](ctx, s.db, "select body from project order by rowid")
}

func (s *Service) Project(ctx context.Context, projectID string) (Project, error) {
	return loadProject(ctx, s.db, projectID)
}

func loadProject(ctx context.Context, q queryer, projectID string) (Project, error) {
	return one[Project](ctx, q, "select body from project where id=?", projectID)
}
