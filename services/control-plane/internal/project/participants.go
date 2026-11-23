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
	participant Participant
}

func locateMention(ctx context.Context, tx *sql.Tx, threadID, ownerID string, input MentionInput) (mentionBinding, error) {
	var binding mentionBinding
	if strings.TrimSpace(input.ID) == "" {
		return binding, problem("invalid_argument", "请选择有效的提及对象")
	}
	binding.Mention = Mention{Kind: input.Kind, ID: input.ID}
	var err error
	switch input.Kind {
	case "registered_agent":
		binding.agent, err = one[RegisteredAgent](ctx, tx, "select body from registered_agent where id=? and owner_id=?", input.ID, ownerID)
		binding.Name = binding.agent.Name
	case "participant":
		binding.participant, err = one[Participant](ctx, tx, `select participant.body from participant
 join registered_agent on registered_agent.id=participant.registered_agent_id
 where participant.id=? and participant.thread_id=? and registered_agent.owner_id=?`, input.ID, threadID, ownerID)
		binding.Name = binding.participant.Name
	default:
		return binding, problem("invalid_argument", "未知的提及类型")
	}
	var business *Error
	if errors.As(err, &business) && business.Code == "not_found" {
		return binding, problem("forbidden", "当前 Thread 无权调用这个提及对象")
	}
	return binding, err
}

func (m mentionBinding) participantForWork(ctx context.Context, tx *sql.Tx, threadID string) (Participant, error) {
	if m.Kind == "participant" {
		return m.participant, nil
	}
	agent := m.agent
	suffixes := []string{"anna", "bruce", "claire", "david", "ella", "frank", "grace", "hugo"}
	var participantName string
	for attempt := 0; ; attempt++ {
		suffix := ""
		if attempt < len(suffixes) {
			suffix = suffixes[attempt]
		} else {
			suffix = rand.Text()
		}
		candidate := agent.Name + "-" + suffix
		var occupied bool
		if err := tx.QueryRowContext(ctx, "select exists(select 1 from participant where thread_id=? and name=?)", threadID, candidate).Scan(&occupied); err != nil {
			return Participant{}, err
		}
		if !occupied {
			participantName = candidate
			break
		}
	}
	session := Session{ID: id("session"), ThreadID: threadID, RegisteredAgentID: agent.ID, NodeID: agent.NodeID, CreatedAt: now()}
	if err := save(ctx, tx, "insert into session(id,thread_id,registered_agent_id,body) values(?,?,?,?)", session, session.ID, threadID, agent.ID); err != nil {
		return Participant{}, err
	}
	participant := Participant{ID: id("participant"), ThreadID: threadID, RegisteredAgentID: agent.ID, Name: participantName, SessionID: session.ID, CreatedAt: now()}
	if err := save(ctx, tx, "insert into participant(id,thread_id,registered_agent_id,name,session_id,body) values(?,?,?,?,?,?)", participant, participant.ID, threadID, agent.ID, participant.Name, participant.SessionID); err != nil {
		return Participant{}, err
	}
	return participant, nil
}
