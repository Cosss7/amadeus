package project

import (
	"context"
	"crypto/rand"
	"database/sql"
)

func resolveMention(ctx context.Context, tx *sql.Tx, threadID, ownerID, name string) (Mention, Participant, error) {
	agents, err := many[RegisteredAgent](ctx, tx, "select body from registered_agent where owner_id=? and name=?", ownerID, name)
	if err != nil {
		return Mention{}, Participant{}, err
	}
	participants, err := many[Participant](ctx, tx, `select participant.body from participant
 join registered_agent on registered_agent.id=participant.registered_agent_id
 where participant.thread_id=? and participant.name=? and registered_agent.owner_id=?`, threadID, name, ownerID)
	if err != nil {
		return Mention{}, Participant{}, err
	}
	if len(agents) > 0 && len(participants) > 0 {
		return Mention{}, Participant{}, problem("conflict", "提及名字存在冲突，请选择可唯一寻址的对象")
	}
	if len(participants) > 0 {
		participant := participants[0]
		return Mention{Kind: "participant", ID: participant.ID, Name: participant.Name}, participant, nil
	}
	if len(agents) == 0 {
		return Mention{}, Participant{}, problem("invalid_argument", "提及对象不存在或不属于当前 Thread：@"+name)
	}
	agent := agents[0]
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
		var occupied int
		if err := tx.QueryRowContext(ctx, `select
 (select count(*) from registered_agent where owner_id=? and name=?) +
 (select count(*) from participant where thread_id=? and name=?)`, ownerID, candidate, threadID, candidate).Scan(&occupied); err != nil {
			return Mention{}, Participant{}, err
		}
		if occupied == 0 {
			participantName = candidate
			break
		}
	}
	session := Session{ID: id("session"), ThreadID: threadID, RegisteredAgentID: agent.ID, NodeID: agent.NodeID, CreatedAt: now()}
	if err := save(ctx, tx, "insert into session(id,thread_id,registered_agent_id,body) values(?,?,?,?)", session, session.ID, threadID, agent.ID); err != nil {
		return Mention{}, Participant{}, err
	}
	participant := Participant{ID: id("participant"), ThreadID: threadID, RegisteredAgentID: agent.ID, Name: participantName, SessionID: session.ID, CreatedAt: now()}
	if err := save(ctx, tx, "insert into participant(id,thread_id,registered_agent_id,name,session_id,body) values(?,?,?,?,?,?)", participant, participant.ID, threadID, agent.ID, participant.Name, participant.SessionID); err != nil {
		return Mention{}, Participant{}, err
	}
	return Mention{Kind: "registered_agent", ID: agent.ID, Name: agent.Name}, participant, nil
}
