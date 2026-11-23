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
	user, err := requestUser(ctx)
	if err != nil {
		return Project{}, err
	}
	p := Project{
		ID: id("project"), Name: strings.TrimSpace(input.Name), CreatorID: user.ID,
		RemoteRepository: strings.TrimSpace(input.RemoteRepository),
		Repository:       strings.TrimSpace(input.Repository), NodeID: strings.TrimSpace(input.NodeID), CreatedAt: now(),
	}
	if p.Name == "" {
		return p, problem("invalid_argument", "项目名称不能为空")
	}
	if p.Repository == "" && p.NodeID != "" {
		return p, problem("invalid_argument", "指定执行节点时必须填写本地仓库路径")
	}
	if p.Repository != "" && !(strings.HasPrefix(p.Repository, "/") || drivePath.MatchString(p.Repository) || strings.HasPrefix(p.Repository, `\\`)) {
		return p, problem("invalid_argument", "仓库必须是执行机器上的绝对路径")
	}
	if p.Repository != "" && p.NodeID == "" {
		nodes, err := s.OwnedNodeIdentities(ctx)
		if err != nil {
			return p, err
		}
		if len(nodes) != 1 {
			return p, problem("invalid_argument", "请选择自己的执行节点")
		}
		p.NodeID = nodes[0].ID
	}
	if p.NodeID != "" {
		if err := s.RequireOwnedNode(ctx, p.NodeID); err != nil {
			return p, err
		}
	}
	err = s.change(ctx, func(tx *sql.Tx) error {
		stored := p
		stored.Repository, stored.NodeID = "", ""
		if err := save(ctx, tx, "insert into project(id,name,creator_id,body) values(?,?,?,?)", stored, p.ID, p.Name, p.CreatorID); err != nil {
			return err
		}
		if p.Repository != "" {
			if _, err := tx.ExecContext(ctx, "insert into project_execution_location(project_id,node_id,repository) values(?,?,?)",
				p.ID, p.NodeID, p.Repository); err != nil {
				return err
			}
		}
		_, err := tx.ExecContext(ctx, "insert into project_member(project_id,user_id) values(?,?)", p.ID, user.ID)
		return err
	})
	return p, err
}

const selectProjectWithLocation = `select json_patch(project.body,json_object('nodeId',location.node_id,'repository',location.repository))
 from project left join project_execution_location location on location.project_id=project.id`

func (s *Service) Projects(ctx context.Context) ([]Project, error) {
	user, err := requestUser(ctx)
	if err != nil {
		return nil, err
	}
	projects, err := many[Project](ctx, s.db, selectProjectWithLocation+`
 join project_member on project_member.project_id=project.id
 where project_member.user_id=? order by project.rowid`, user.ID)
	if err != nil {
		return nil, err
	}
	for i := range projects {
		projects[i] = visibleProject(projects[i], user.ID)
	}
	return projects, nil
}

func (s *Service) NodeProjects(ctx context.Context, nodeID string) ([]p.ProjectAuthorization, error) {
	return many[p.ProjectAuthorization](ctx, s.db, `select json_object('id',location.project_id,'repository',location.repository)
 from project_execution_location location join project on project.id=location.project_id
 join node_identity node on node.id=location.node_id and node.owner_id=project.creator_id
 where location.node_id=? order by location.rowid`, nodeID)
}

func (s *Service) Project(ctx context.Context, projectID string) (Project, error) {
	return loadProject(ctx, s.db, projectID)
}

func loadProject(ctx context.Context, q queryer, projectID string) (Project, error) {
	return one[Project](ctx, q, selectProjectWithLocation+" where project.id=?", projectID)
}
