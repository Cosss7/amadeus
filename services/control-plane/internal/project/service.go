package project

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/url"
	"regexp"
	"strings"
	"unicode/utf8"
)

var agentName = regexp.MustCompile(`^[\p{L}\p{N}_-]+$`)
var drivePath = regexp.MustCompile(`^[A-Za-z]:[/\\]`)

func (s *Service) CreateAgent(ctx context.Context, input AgentInput) (RegisteredAgent, error) {
	user, err := requestUser(ctx)
	if err != nil {
		return RegisteredAgent{}, err
	}
	a := RegisteredAgent{ID: id("agent"), OwnerID: user.ID, NodeID: strings.TrimSpace(input.NodeID), Name: strings.TrimSpace(input.Name), EngineID: strings.TrimSpace(input.EngineID), Model: strings.TrimSpace(input.Model), Options: input.Options, CreatedAt: now()}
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
	if a.NodeID == "" {
		a.NodeID, err = s.onlyOwnedNode(ctx)
		if err != nil {
			return a, err
		}
		if a.NodeID == "" {
			return a, problem("invalid_argument", "请选择自己的执行节点")
		}
	}
	err = s.change(ctx, func(tx *sql.Tx) error {
		if err := requireOwnedNode(ctx, tx, user.ID, a.NodeID); err != nil {
			return err
		}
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
		return save(ctx, tx, "insert into registered_agent(id,owner_id,node_id,name,body) values(?,?,?,?,?)", a, a.ID, a.OwnerID, a.NodeID, a.Name)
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
	user, err := requestUser(ctx)
	if err != nil {
		return Project{}, err
	}
	p := Project{
		ID: id("project"), Name: strings.TrimSpace(input.Name), CreatorID: user.ID,
		RemoteRepository: strings.TrimSpace(input.RemoteRepository), CreatedAt: now(),
	}
	if p.Name == "" {
		return p, problem("invalid_argument", "项目名称不能为空")
	}
	if strings.Contains(p.RemoteRepository, "://") {
		remote, err := url.Parse(p.RemoteRepository)
		if err != nil {
			return p, problem("invalid_argument", "远程仓库地址格式无效")
		}
		if remote.User != nil {
			_, hasPassword := remote.User.Password()
			if hasPassword || remote.Scheme != "ssh" {
				return p, problem("invalid_argument", "请在执行节点配置远程仓库凭据")
			}
		}
	}
	var nodeID string
	var location ProjectLocationInput
	if input.Location != nil {
		nodeID = strings.TrimSpace(input.Location.NodeID)
		location, err = normalizeLocation(input.Location.ProjectLocationInput)
		if err != nil {
			return p, err
		}
		if nodeID == "" {
			return p, problem("invalid_argument", "请选择自己的执行节点")
		}
	} else if p.RemoteRepository != "" {
		nodeID, err = s.onlyOwnedNode(ctx)
		if err != nil {
			return p, err
		}
	}
	err = s.change(ctx, func(tx *sql.Tx) error {
		if err := save(ctx, tx, "insert into project(id,name,creator_id,body) values(?,?,?,?)", p, p.ID, p.Name, p.CreatorID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, "insert into project_member(project_id,user_id) values(?,?)", p.ID, user.ID); err != nil {
			return err
		}
		if nodeID != "" {
			if err := requireOwnedNode(ctx, tx, user.ID, nodeID); err != nil {
				return err
			}
			_, err := queueProjectLocation(ctx, tx, p, nodeID, location)
			return err
		}
		return nil
	})
	return p, err
}

func (s *Service) Projects(ctx context.Context) ([]Project, error) {
	user, err := requestUser(ctx)
	if err != nil {
		return nil, err
	}
	return many[Project](ctx, s.db, `select project.body from project
 join project_member on project_member.project_id=project.id
 where project_member.user_id=? order by project.rowid`, user.ID)
}

func (s *Service) Project(ctx context.Context, projectID string) (Project, error) {
	return loadProject(ctx, s.db, projectID)
}

func loadProject(ctx context.Context, q queryer, projectID string) (Project, error) {
	return one[Project](ctx, q, "select body from project where id=?", projectID)
}
