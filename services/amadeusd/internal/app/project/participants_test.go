package project

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
)

func registerThreadAgent(t *testing.T, s *projectFixture, name, model string) RegisteredAgent {
	t.Helper()
	nodeID, err := s.onlyOwnedNode(testUserContext())
	if err != nil {
		t.Fatal(err)
	}
	agent, err := s.CreateAgent(testUserContext(), AgentInput{NodeID: nodeID, Name: name, EngineID: "dsh", Model: model})
	if err != nil {
		t.Fatal(err)
	}
	return agent
}

func registeredMention(t *testing.T, s *projectFixture, name string) *MentionInput {
	t.Helper()
	agents, err := s.Agents(testUserContext())
	if err != nil {
		t.Fatal(err)
	}
	for _, agent := range agents {
		if agent.Name == name {
			return &MentionInput{Kind: "registered_agent", ID: agent.ID}
		}
	}
	t.Fatalf("registration %s does not exist", name)
	return nil
}

func participantMention(id string) *MentionInput {
	return &MentionInput{Kind: "participant", ID: id}
}

func tableCount(t *testing.T, s *projectFixture, table string) int {
	t.Helper()
	var count int
	if err := s.db.QueryRow("select count(*) from " + table).Scan(&count); err != nil {
		t.Fatal(err)
	}
	return count
}

func TestInvitationsAndContinuationsKeepIndependentSessionBindings(t *testing.T) {
	ctx := testUserContext()
	filename := filepath.Join(t.TempDir(), "collaboration.db")
	s := testStore(t, filename)
	project := threadProject(t, s)
	dsh := registerThreadAgent(t, s, "dsh", "first-model")
	helper := registerThreadAgent(t, s, "helper", "second-model")
	input := CreateThreadInput{ClientID: "invite-a", ProjectID: project.ID, Title: "协作", Body: "开始处理", Mention: registeredMention(t, s, "dsh")}
	detail, err := s.CreateThread(ctx, input)
	if err != nil || len(detail.Participants) != 1 {
		t.Fatal(detail, err)
	}
	a := detail.Participants[0]
	first := detail.Posts[0]
	if a.RegisteredAgentID != dsh.ID || !strings.HasPrefix(a.Name, "dsh-") || first.Mention == nil || first.Mention.Kind != "registered_agent" || first.Mention.ID != dsh.ID || first.Work == nil || first.Work.ParticipantID != a.ID || first.Work.SessionID != a.SessionID || first.Work.State != "queued" || first.Work.Sequence != 1 {
		t.Fatal(detail)
	}
	second, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "invite-b", Body: input.Body, Mention: input.Mention})
	if err != nil || second.Work == nil || second.Work.ParticipantID == a.ID || second.Work.SessionID == a.SessionID {
		t.Fatal(second, err)
	}
	loaded, err := s.Thread(ctx, detail.Thread.ID)
	if err != nil || len(loaded.Participants) != 2 {
		t.Fatal(loaded, err)
	}
	b := loaded.Participants[1]
	continued, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "continue-a", Body: "继续处理", Mention: participantMention(a.ID)})
	if err != nil || continued.Mention == nil || continued.Mention.Kind != "participant" || continued.Mention.ID != a.ID || continued.Work.SessionID != a.SessionID || continued.Work.Sequence != 3 {
		t.Fatal(continued, err)
	}
	if tableCount(t, s, "registered_agent") != 2 || tableCount(t, s, "participant") != 2 || tableCount(t, s, "session") != 2 || tableCount(t, s, "work") != 3 {
		t.Fatal("invitation changed registrations or continuation created a session")
	}
	configuration, err := s.Agent(ctx, dsh.ID)
	if err != nil || configuration.Model != dsh.Model {
		t.Fatal(configuration, err)
	}
	configuration, err = s.Agent(ctx, helper.ID)
	if err != nil || configuration.Model != helper.Model {
		t.Fatal(configuration, err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = testStore(t, filename)
	replayed, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "invite-b", Body: input.Body, Mention: input.Mention})
	if err != nil || !reflect.DeepEqual(replayed, second) {
		t.Fatal("restart lost invitation idempotency", replayed, err)
	}
	afterRestart, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "continue-after-restart", Body: "继续", Mention: participantMention(a.ID)})
	if err != nil || afterRestart.Work.SessionID != a.SessionID || afterRestart.Work.ParticipantID != a.ID || afterRestart.Work.Sequence != 4 {
		t.Fatal(afterRestart, err)
	}
	loaded, err = s.Thread(ctx, detail.Thread.ID)
	if err != nil || len(loaded.Participants) != 2 || loaded.Participants[0] != a || loaded.Participants[1] != b {
		t.Fatal("restart changed name/session bindings", loaded, err)
	}
	for _, participant := range loaded.Participants {
		session, err := one[Session](ctx, s.db, "select body from session where id=?", participant.SessionID)
		if err != nil || session.ThreadID != participant.ThreadID || session.RegisteredAgentID != participant.RegisteredAgentID {
			t.Fatal(participant, session, err)
		}
	}
}

func TestExplicitMentionValidationHasNoSideEffects(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project := threadProject(t, s)
	registerThreadAgent(t, s, "dsh", "model")
	input := threadInput(project, "source")
	input.Mention = registeredMention(t, s, "dsh")
	source, err := s.CreateThread(ctx, input)
	if err != nil {
		t.Fatal(err)
	}
	target, err := s.CreateThread(ctx, threadInput(project, "target"))
	if err != nil {
		t.Fatal(err)
	}
	beforePosts, beforeParticipants, beforeSessions, beforeWorks := tableCount(t, s, "post"), tableCount(t, s, "participant"), tableCount(t, s, "session"), tableCount(t, s, "work")
	for _, test := range []struct {
		target *MentionInput
		code   string
	}{
		{participantMention(source.Participants[0].ID), "forbidden"},
		{&MentionInput{Kind: "registered_agent", ID: "missing"}, "forbidden"},
		{&MentionInput{Kind: "user", ID: "id"}, "invalid_argument"},
		{&MentionInput{Kind: "participant"}, "invalid_argument"},
	} {
		_, err := s.CreatePost(ctx, target.Thread.ID, CreatePostInput{ClientID: "retry", Body: "处理", Mention: test.target})
		requireCode(t, err, test.code)
	}
	invalidFirst := threadInput(project, "invalid")
	invalidFirst.Mention = participantMention(source.Participants[0].ID)
	_, err = s.CreateThread(ctx, invalidFirst)
	requireCode(t, err, "invalid_argument")
	if tableCount(t, s, "post") != beforePosts || tableCount(t, s, "participant") != beforeParticipants || tableCount(t, s, "session") != beforeSessions || tableCount(t, s, "work") != beforeWorks || tableCount(t, s, "thread") != 2 {
		t.Fatal("rejected publication created records")
	}
	retried, err := s.CreatePost(ctx, target.Thread.ID, CreatePostInput{ClientID: "retry", Body: "开始。", Mention: input.Mention})
	if err != nil || retried.Work == nil || retried.Work.Sequence != 1 {
		t.Fatal(retried, err)
	}
}

func TestSameNameTargetsRemainDistinctAndTextIsInert(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project := threadProject(t, s)
	registerThreadAgent(t, s, "dsh", "default")
	registered := registerThreadAgent(t, s, "dsh-anna", "separate")
	input := threadInput(project, "invite")
	input.Mention = registeredMention(t, s, "dsh")
	detail, err := s.CreateThread(ctx, input)
	if err != nil || detail.Participants[0].Name != registered.Name {
		t.Fatal(detail, err)
	}
	participant := detail.Participants[0]
	body := "@dsh-anna 处理"
	post, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "literal", Body: body})
	if err != nil || post.Work != nil || post.Mention != nil || post.Body != body {
		t.Fatal(post, err)
	}
	newWork := CreatePostInput{ClientID: "select", Body: body, Mention: &MentionInput{Kind: "registered_agent", ID: registered.ID}}
	post, err = s.CreatePost(ctx, detail.Thread.ID, newWork)
	if err != nil || post.Work.SessionID == participant.SessionID || post.Mention.ID != registered.ID {
		t.Fatal(post, err)
	}
	newWork.Mention = participantMention(participant.ID)
	_, err = s.CreatePost(ctx, detail.Thread.ID, newWork)
	requireCode(t, err, "conflict")
	newWork.ClientID = "resume"
	post, err = s.CreatePost(ctx, detail.Thread.ID, newWork)
	if err != nil || post.Work.SessionID != participant.SessionID || post.Mention.ID != participant.ID {
		t.Fatal(post, err)
	}
}

func TestWorkCreationFailureRollsBackEveryPublicationRecord(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project := threadProject(t, s)
	registerThreadAgent(t, s, "dsh", "model")
	detail, err := s.CreateThread(ctx, threadInput(project, "ordinary"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Exec("create trigger reject_work before insert on work begin select raise(abort,'injected Work failure'); end"); err != nil {
		t.Fatal(err)
	}
	_, err = s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "invite", Body: "处理", Mention: registeredMention(t, s, "dsh")})
	if err == nil {
		t.Fatal("injected Work failure was ignored")
	}
	input := threadInput(project, "new-thread")
	input.Mention = registeredMention(t, s, "dsh")
	input.Body = "处理"
	if _, err := s.CreateThread(ctx, input); err == nil {
		t.Fatal("injected first Work failure was ignored")
	}
	if tableCount(t, s, "thread") != 1 || tableCount(t, s, "post") != 1 || tableCount(t, s, "participant") != 0 || tableCount(t, s, "session") != 0 || tableCount(t, s, "work") != 0 {
		t.Fatal("failed Work left a partial invitation")
	}
	if _, err := s.db.Exec("drop trigger reject_work"); err != nil {
		t.Fatal(err)
	}
	post, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "invite", Body: "处理", Mention: registeredMention(t, s, "dsh")})
	if err != nil || post.Sequence != 2 || post.Work.Sequence != 1 {
		t.Fatal("rollback consumed a publication or work identity", post, err)
	}
	created, err := s.CreateThread(ctx, input)
	if err != nil || len(created.Participants) != 1 || created.Posts[0].Work.Sequence != 1 {
		t.Fatal(created, err)
	}
}

func TestConcurrentInvitationsAreUniqueAndWorkOrderMatchesPosts(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project := threadProject(t, s)
	registerThreadAgent(t, s, "dsh", "model")
	detail, err := s.CreateThread(ctx, threadInput(project, "create"))
	if err != nil {
		t.Fatal(err)
	}
	const invitations = 12
	var wg sync.WaitGroup
	results := make(chan Post, invitations*2)
	failures := make(chan error, invitations*2)
	for index := 0; index < invitations; index++ {
		for replay := 0; replay < 2; replay++ {
			wg.Add(1)
			go func(index int) {
				defer wg.Done()
				post, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: fmt.Sprint(index), Body: "处理", Mention: registeredMention(t, s, "dsh")})
				if err != nil {
					failures <- err
				} else {
					results <- post
				}
			}(index)
		}
	}
	wg.Wait()
	close(results)
	close(failures)
	for err := range failures {
		t.Fatal(err)
	}
	posts := map[string]bool{}
	for post := range results {
		posts[post.ID] = true
	}
	loaded, err := s.Thread(ctx, detail.Thread.ID)
	if err != nil || len(posts) != invitations || len(loaded.Participants) != invitations || len(loaded.Posts) != invitations+1 || tableCount(t, s, "session") != invitations || tableCount(t, s, "work") != invitations {
		t.Fatal(loaded, err)
	}
	names, sessions := map[string]bool{}, map[string]bool{}
	for _, participant := range loaded.Participants {
		if names[participant.Name] || sessions[participant.SessionID] {
			t.Fatal("concurrent invitation reused identity", participant)
		}
		names[participant.Name], sessions[participant.SessionID] = true, true
	}
	for index, post := range loaded.Posts {
		if index == 0 {
			if post.Work != nil {
				t.Fatal("ordinary Post created Work")
			}
			continue
		}
		if post.Work == nil || post.Work.Sequence != int64(index) || post.Work.PostID != post.ID || post.Sequence != int64(index+1) {
			t.Fatal("Work order did not match formal publication order", post)
		}
	}
}

func TestPostWorkIsReadFromAuthoritativeWorkRecord(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project := threadProject(t, s)
	registerThreadAgent(t, s, "dsh", "model")
	detail, err := s.CreateThread(ctx, threadInput(project, "create"))
	if err != nil {
		t.Fatal(err)
	}
	input := CreatePostInput{ClientID: "invite", Body: "处理", Mention: registeredMention(t, s, "dsh")}
	post, err := s.CreatePost(ctx, detail.Thread.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	var copied int
	if err := s.db.QueryRow("select count(*) from post where json_type(body,'$.work') is not null").Scan(&copied); err != nil || copied != 0 {
		t.Fatal("Post JSON contains a duplicate Work state", copied, err)
	}
	// Simulate a future executor changing only the authoritative Work record.
	work := *post.Work
	work.State = "running"
	encoded, err := json.Marshal(work)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Exec("update work set state=?,body=? where id=?", work.State, string(encoded), work.ID); err != nil {
		t.Fatal(err)
	}
	loaded, err := s.Thread(ctx, detail.Thread.ID)
	if err != nil || loaded.Posts[1].Work.State != "running" {
		t.Fatal("Thread returned a stale Work snapshot", loaded, err)
	}
	replayed, err := s.CreatePost(ctx, detail.Thread.ID, input)
	if err != nil || replayed.Work.State != "running" {
		t.Fatal("idempotent replay returned a stale Work snapshot", replayed, err)
	}
}
