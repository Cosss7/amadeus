package project

import (
	"context"
	"database/sql"
	"encoding/json"
	"regexp"
	"strings"
	"unicode/utf8"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

var agentName = regexp.MustCompile(`^[\p{L}\p{N}_-]+$`)
var drivePath = regexp.MustCompile(`^[A-Za-z]:[/\\]`)

func (s *Service) CreateAgent(ctx context.Context, input AgentInput) (RegisteredAgent, error) {
	user, err := requestUser(ctx)
	if err != nil {
		return RegisteredAgent{}, err
	}
	a := RegisteredAgent{ID: id("agent"), OwnerID: user.ID, Name: strings.TrimSpace(input.Name), EngineID: strings.TrimSpace(input.EngineID), Model: strings.TrimSpace(input.Model), Options: input.Options, CreatedAt: now()}
	if a.Name == "" || !agentName.MatchString(a.Name) || utf8.RuneCountInString(a.Name) > 64 {
		return a, problem("invalid_argument", "注册名须为 1～64 个字母、数字、下划线或连字符")
	}
	if a.EngineID != "dsh" && a.EngineID != "fake" {
		return a, problem("invalid_argument", "不支持的引擎")
	}
	for key, raw := range a.Options {
		if a.EngineID != "dsh" {
			return a, problem("invalid_argument", "fake 不支持额外引擎选项")
		}
		switch key {
		case "reasoningEffort":
			var value string
			if json.Unmarshal(raw, &value) != nil || strings.TrimSpace(value) == "" {
				return a, problem("invalid_argument", "reasoningEffort 必须是非空字符串")
			}
		case "maxTokens":
			var value int64
			if json.Unmarshal(raw, &value) != nil || value <= 0 {
				return a, problem("invalid_argument", "maxTokens 必须是正整数")
			}
		default:
			return a, problem("invalid_argument", "不支持的 dsh 选项："+key)
		}
	}
	err = s.change(ctx, func(tx *sql.Tx) error {
		var count int
		if err := tx.QueryRowContext(ctx, "select count(*) from registered_agent where owner_id=? and name=?", user.ID, a.Name).Scan(&count); err != nil {
			return err
		}
		if count != 0 {
			return problem("conflict", "注册名已被占用")
		}
		if err := tx.QueryRowContext(ctx, "select count(*) from participant join registered_agent on registered_agent.id=participant.registered_agent_id where registered_agent.owner_id=? and participant.name=?", user.ID, a.Name).Scan(&count); err != nil {
			return err
		}
		if count != 0 {
			return problem("conflict", "注册名与已有 Thread 参与者同名，请选择其他注册名")
		}
		return save(ctx, tx, "insert into registered_agent(id,owner_id,name,body) values(?,?,?,?)", a, a.ID, a.OwnerID, a.Name)
	})
	return a, err
}

func (s *Service) Agents(ctx context.Context) ([]RegisteredAgent, error) {
	user, err := requestUser(ctx)
	if err != nil {
		return nil, err
	}
	return many[RegisteredAgent](ctx, s.db, "select body from registered_agent where owner_id=? order by rowid", user.ID)
}

func (s *Service) Agent(ctx context.Context, agentID string) (RegisteredAgent, error) {
	user, err := requestUser(ctx)
	if err != nil {
		return RegisteredAgent{}, err
	}
	return one[RegisteredAgent](ctx, s.db, "select body from registered_agent where id=? and owner_id=?", agentID, user.ID)
}

func (s *Service) CreateProject(ctx context.Context, input ProjectInput) (Project, error) {
	p := Project{ID: id("project"), Name: strings.TrimSpace(input.Name), Repository: strings.TrimSpace(input.Repository), NodeID: strings.TrimSpace(input.NodeID), CreatedAt: now()}
	if p.Name == "" {
		return p, problem("invalid_argument", "项目名称不能为空")
	}
	if p.Repository == "" || !(strings.HasPrefix(p.Repository, "/") || drivePath.MatchString(p.Repository) || strings.HasPrefix(p.Repository, `\\`)) {
		return p, problem("invalid_argument", "仓库必须是执行机器上的绝对路径")
	}
	if p.NodeID == "" {
		var err error
		p.NodeID, err = s.LocalNodeID(ctx)
		if err != nil {
			return p, err
		}
		if p.NodeID == "" {
			return p, problem("invalid_argument", "尚未登记本机节点，请填写执行节点")
		}
	}
	err := s.change(ctx, func(tx *sql.Tx) error {
		return save(ctx, tx, "insert into project(id,name,body) values(?,?,?)", p, p.ID, p.Name)
	})
	return p, err
}

func (s *Service) Projects(ctx context.Context) ([]Project, error) {
	return many[Project](ctx, s.db, "select body from project order by rowid")
}

func (s *Service) NodeProjects(ctx context.Context, nodeID string) ([]p.ProjectAuthorization, error) {
	return many[p.ProjectAuthorization](ctx, s.db, "select body from project where json_extract(body,'$.nodeId')=? order by rowid", nodeID)
}

func (s *Service) Project(ctx context.Context, projectID string) (Project, error) {
	return one[Project](ctx, s.db, "select body from project where id=?", projectID)
}
