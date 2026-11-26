package project

import (
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"strings"
)

type mentionBinding struct {
	Mention
	agent       RegisteredAgent
	threadAgent ThreadAgent
	router      RouterAgent
}

func locateMention(ctx context.Context, tx *sql.Tx, threadID, ownerID string, input MentionInput) (mentionBinding, error) {
	var binding mentionBinding
	if strings.TrimSpace(input.ID) == "" {
		return binding, problem("invalid_argument", "请选择有效的提及对象")
	}
	binding.Mention = Mention{Kind: input.Kind, ID: input.ID}
	var err error
	switch input.Kind {
	case "router_agent":
		binding.router, err = routerAgent(ctx, tx, ownerID)
		if err != nil {
			return binding, err
		}
		if binding.router.ID != input.ID || binding.router.RegisteredAgentID == "" {
			return binding, problem("forbidden", "当前 Thread 无权调用这个 Router Agent")
		}
		binding.Name = binding.router.Name
	case "registered_agent":
		binding.agent, err = one[RegisteredAgent](ctx, tx, "select body from registered_agent where id=? and owner_id=?", input.ID, ownerID)
		binding.Name = binding.agent.Name
	case "thread_agent":
		binding.threadAgent, err = one[ThreadAgent](ctx, tx, `select thread_agent.body from thread_agent
 join registered_agent on registered_agent.id=thread_agent.registered_agent_id
 where thread_agent.id=? and thread_agent.thread_id=? and registered_agent.owner_id=?`, input.ID, threadID, ownerID)
		binding.Name = binding.threadAgent.Name
	default:
		return binding, problem("invalid_argument", "未知的提及类型")
	}
	var business *Error
	if errors.As(err, &business) && business.Code == "not_found" {
		return binding, problem("forbidden", "当前 Thread 无权调用这个提及对象")
	}
	return binding, err
}

func (m mentionBinding) threadAgentForWork(ctx context.Context, tx *sql.Tx, threadID string) (ThreadAgent, error) {
	if m.Kind == "thread_agent" {
		return m.threadAgent, nil
	}
	agent := m.agent
	suffixes := []string{"anna", "bruce", "claire", "david", "ella", "frank", "grace", "hugo"}
	var threadAgentName string
	for attempt := 0; ; attempt++ {
		suffix := ""
		if attempt < len(suffixes) {
			suffix = suffixes[attempt]
		} else {
			suffix = rand.Text()
		}
		candidate := agent.Name + "-" + suffix
		var occupied bool
		if err := tx.QueryRowContext(ctx, "select exists(select 1 from thread_agent where thread_id=? and name=?)", threadID, candidate).Scan(&occupied); err != nil {
			return ThreadAgent{}, err
		}
		if !occupied {
			threadAgentName = candidate
			break
		}
	}
	session := Session{ID: id("session"), ThreadID: threadID, RegisteredAgentID: agent.ID, NodeID: agent.NodeID, CreatedAt: now()}
	if err := save(ctx, tx, "insert into session(id,thread_id,registered_agent_id,body) values(?,?,?,?)", session, session.ID, threadID, agent.ID); err != nil {
		return ThreadAgent{}, err
	}
	threadAgent := ThreadAgent{ID: id("thread_agent"), ThreadID: threadID, RegisteredAgentID: agent.ID, Name: threadAgentName, SessionID: session.ID, CreatedAt: now()}
	if err := save(ctx, tx, "insert into thread_agent(id,thread_id,registered_agent_id,name,session_id,body) values(?,?,?,?,?,?)", threadAgent, threadAgent.ID, threadID, agent.ID, threadAgent.Name, threadAgent.SessionID); err != nil {
		return ThreadAgent{}, err
	}
	return threadAgent, nil
}
