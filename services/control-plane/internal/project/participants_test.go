package project

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
)

func registerThreadAgent(t *testing.T, s *Service, name, model string) RegisteredAgent {
	t.Helper()
	agent, err := s.CreateAgent(context.Background(), AgentInput{Name: name, EngineID: "dsh", Model: model})
	if err != nil {
		t.Fatal(err)
	}
	return agent
}

func tableCount(t *testing.T, s *Service, table string) int {
	t.Helper()
	var count int
	if err := s.db.QueryRow("select count(*) from " + table).Scan(&count); err != nil {
		t.Fatal(err)
	}
	return count
}

func TestInvitationsAndAgentPostsKeepIndependentSessionBindings(t *testing.T) {
	ctx := context.Background()
	filename := filepath.Join(t.TempDir(), "collaboration.db")
	s := testStore(t, filename)
	project := threadProject(t, s)
	dsh := registerThreadAgent(t, s, "dsh", "first-model")
	helper := registerThreadAgent(t, s, "helper", "second-model")
	input := CreateThreadInput{ClientID: "invite-a", ProjectID: project.ID, Title: "协作", Body: "@dsh 开始处理"}
	detail, err := s.CreateThread(ctx, input)
	if err != nil || len(detail.Participants) != 1 {
		t.Fatal(detail, err)
	}
	a := detail.Participants[0]
	first := detail.Posts[0]
	if a.RegisteredAgentID != dsh.ID || !strings.HasPrefix(a.Name, "dsh-") || first.Mention == nil || first.Mention.Kind != "registered_agent" || first.Mention.ID != dsh.ID || first.Work == nil || first.Work.ParticipantID != a.ID || first.Work.SessionID != a.SessionID || first.Work.State != "queued" || first.Work.Sequence != 1 {
		t.Fatal(detail)
	}
	second, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "invite-b", Body: input.Body})
	if err != nil || second.Work == nil || second.Work.ParticipantID == a.ID || second.Work.SessionID == a.SessionID {
		t.Fatal(second, err)
	}
	loaded, err := s.Thread(ctx, detail.Thread.ID)
	if err != nil || len(loaded.Participants) != 2 {
		t.Fatal(loaded, err)
	}
	b := loaded.Participants[1]
	continued, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "continue-a", Body: "@" + a.Name + " 继续处理"})
	if err != nil || continued.Mention == nil || continued.Mention.Kind != "participant" || continued.Mention.ID != a.ID || continued.Work.SessionID != a.SessionID || continued.Work.Sequence != 3 {
		t.Fatal(continued, err)
	}
	agentInput := CreatePostInput{ClientID: "handoff", Body: "@helper 请帮忙检查"}
	agentPost, err := s.PublishAgentPost(ctx, detail.Thread.ID, a.ID, agentInput)
	if err != nil || agentPost.Author != (Author{Kind: "agent", ID: a.ID, Name: a.Name}) || agentPost.Mention.ID != helper.ID || agentPost.Work.Sequence != 4 {
		t.Fatal(agentPost, err)
	}
	replayed, err := s.PublishAgentPost(ctx, detail.Thread.ID, a.ID, agentInput)
	if err != nil || !reflect.DeepEqual(replayed, agentPost) {
		t.Fatal("Agent replay duplicated publication or work", replayed, err)
	}
	agentContinue, err := s.PublishAgentPost(ctx, detail.Thread.ID, b.ID, CreatePostInput{ClientID: "handoff", Body: "@" + a.Name + " 接续处理"})
	if err != nil || agentContinue.Author.ID != b.ID || agentContinue.Work.SessionID != a.SessionID || agentContinue.Work.Sequence != 5 {
		t.Fatal(agentContinue, err)
	}
	ordinary, err := s.PublishAgentPost(ctx, detail.Thread.ID, a.ID, CreatePostInput{ClientID: "progress", Body: "我补充了进展，尚未结束。"})
	if err != nil || ordinary.Work != nil || ordinary.Mention != nil {
		t.Fatal(ordinary, err)
	}
	if tableCount(t, s, "registered_agent") != 2 || tableCount(t, s, "participant") != 3 || tableCount(t, s, "session") != 3 || tableCount(t, s, "work") != 5 {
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
	replayed, err = s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "invite-b", Body: input.Body})
	if err != nil || !reflect.DeepEqual(replayed, second) {
		t.Fatal("restart lost invitation idempotency", replayed, err)
	}
	afterRestart, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "continue-after-restart", Body: "@" + a.Name + " 继续"})
	if err != nil || afterRestart.Work.SessionID != a.SessionID || afterRestart.Work.ParticipantID != a.ID || afterRestart.Work.Sequence != 6 {
		t.Fatal(afterRestart, err)
	}
	loaded, err = s.Thread(ctx, detail.Thread.ID)
	if err != nil || len(loaded.Participants) != 3 || loaded.Participants[0] != a || loaded.Participants[1] != b {
		t.Fatal("restart changed name/session bindings", loaded, err)
	}
	for _, participant := range loaded.Participants {
		session, err := one[Session](ctx, s.db, "select body from session where id=?", participant.SessionID)
		if err != nil || session.ThreadID != participant.ThreadID || session.RegisteredAgentID != participant.RegisteredAgentID {
			t.Fatal(participant, session, err)
		}
	}
}

func TestInvalidMentionsAndForeignAuthorsHaveNoSideEffects(t *testing.T) {
	ctx := context.Background()
	s := testStore(t, ":memory:")
	project := threadProject(t, s)
	registerThreadAgent(t, s, "dsh", "model")
	input := threadInput(project, "source")
	input.Body = "@dsh 开始"
	source, err := s.CreateThread(ctx, input)
	if err != nil {
		t.Fatal(err)
	}
	target, err := s.CreateThread(ctx, threadInput(project, "target"))
	if err != nil {
		t.Fatal(err)
	}
	beforePosts, beforeParticipants, beforeSessions, beforeWorks := tableCount(t, s, "post"), tableCount(t, s, "participant"), tableCount(t, s, "session"), tableCount(t, s, "work")
	for _, body := range []string{"@missing 处理", "@dsh-extra 处理", "@dsh @dsh", "@dsh @missing", "@dsh@helper", "@dsh.@helper", "@dsh-@helper", "@dsh.@dsh", "@dsh@dsh", "@dsh@dsh@dsh", "@" + source.Participants[0].Name + " 继续"} {
		_, err := s.CreatePost(ctx, target.Thread.ID, CreatePostInput{ClientID: "retry", Body: body})
		requireCode(t, err, "invalid_argument")
	}
	_, err = s.PublishAgentPost(ctx, target.Thread.ID, source.Participants[0].ID, CreatePostInput{ClientID: "foreign-author", Body: "正文"})
	requireCode(t, err, "not_found")
	_, err = s.PublishAgentPost(ctx, source.Thread.ID, source.Participants[0].ID, CreatePostInput{ClientID: "bad-agent", Body: "@dsh @dsh"})
	requireCode(t, err, "invalid_argument")
	badCreation := threadInput(project, "invalid-creation")
	badCreation.Body = "@dsh.@helper"
	_, err = s.CreateThread(ctx, badCreation)
	requireCode(t, err, "invalid_argument")
	if tableCount(t, s, "post") != beforePosts || tableCount(t, s, "participant") != beforeParticipants || tableCount(t, s, "session") != beforeSessions || tableCount(t, s, "work") != beforeWorks || tableCount(t, s, "thread") != 2 {
		t.Fatal("rejected publication created records")
	}
	retried, err := s.CreatePost(ctx, target.Thread.ID, CreatePostInput{ClientID: "retry", Body: "邮箱alice@example.com，请@dsh，开始。"})
	if err != nil || retried.Work == nil || retried.Work.Sequence != 1 {
		t.Fatal(retried, err)
	}
	if target.Participants == nil {
		t.Fatal("empty participants must be an array")
	}
}

func TestParticipantNamesCannotAmbiguouslyBecomeRegisteredNames(t *testing.T) {
	ctx := context.Background()
	s := testStore(t, ":memory:")
	project := threadProject(t, s)
	registerThreadAgent(t, s, "dsh", "default")
	reserved := registerThreadAgent(t, s, "dsh-anna", "separate")
	input := threadInput(project, "invite")
	input.Body = "@dsh 处理"
	detail, err := s.CreateThread(ctx, input)
	if err != nil || detail.Participants[0].Name != "dsh-bruce" {
		t.Fatal("generation did not skip a registered name", detail, err)
	}
	_, err = s.CreateAgent(ctx, AgentInput{Name: detail.Participants[0].Name, EngineID: "dsh"})
	requireCode(t, err, "conflict")
	post, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "exact-name", Body: "@dsh-anna 处理"})
	if err != nil || post.Mention.Kind != "registered_agent" || post.Mention.ID != reserved.ID || !strings.HasPrefix(post.Work.ParticipantName, "dsh-anna-") {
		t.Fatal("registered prefix was interpreted as another participant", post, err)
	}
	for _, suffix := range []string{"claire", "david", "ella", "frank", "grace", "hugo"} {
		registerThreadAgent(t, s, "dsh-"+suffix, "reserved")
	}
	fallback, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "fallback", Body: "@dsh 处理"})
	if err != nil || fallback.Work.ParticipantName == detail.Participants[0].Name || !strings.HasPrefix(fallback.Work.ParticipantName, "dsh-") {
		t.Fatal(fallback, err)
	}
	agents, err := s.Agents(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, agent := range agents {
		if agent.Name == fallback.Work.ParticipantName {
			t.Fatal("random fallback collided with registration", agent)
		}
	}
}

func TestWorkCreationFailureRollsBackEveryPublicationRecord(t *testing.T) {
	ctx := context.Background()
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
	_, err = s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "invite", Body: "@dsh 处理"})
	if err == nil {
		t.Fatal("injected Work failure was ignored")
	}
	input := threadInput(project, "new-thread")
	input.Body = "@dsh 处理"
	if _, err := s.CreateThread(ctx, input); err == nil {
		t.Fatal("injected first Work failure was ignored")
	}
	if tableCount(t, s, "thread") != 1 || tableCount(t, s, "post") != 1 || tableCount(t, s, "participant") != 0 || tableCount(t, s, "session") != 0 || tableCount(t, s, "work") != 0 {
		t.Fatal("failed Work left a partial invitation")
	}
	if _, err := s.db.Exec("drop trigger reject_work"); err != nil {
		t.Fatal(err)
	}
	post, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "invite", Body: "@dsh 处理"})
	if err != nil || post.Sequence != 2 || post.Work.Sequence != 1 {
		t.Fatal("rollback consumed a publication or work identity", post, err)
	}
	created, err := s.CreateThread(ctx, input)
	if err != nil || len(created.Participants) != 1 || created.Posts[0].Work.Sequence != 1 {
		t.Fatal(created, err)
	}
}

func TestConcurrentInvitationsAreUniqueAndWorkOrderMatchesPosts(t *testing.T) {
	ctx := context.Background()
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
				post, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: fmt.Sprint(index), Body: "@dsh 处理"})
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
	ctx := context.Background()
	s := testStore(t, ":memory:")
	project := threadProject(t, s)
	registerThreadAgent(t, s, "dsh", "model")
	detail, err := s.CreateThread(ctx, threadInput(project, "create"))
	if err != nil {
		t.Fatal(err)
	}
	input := CreatePostInput{ClientID: "invite", Body: "@dsh 处理"}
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

func TestConcurrentRegistrationAndInvitationCannotClaimTheSameName(t *testing.T) {
	ctx := context.Background()
	s := testStore(t, ":memory:")
	project := threadProject(t, s)
	registerThreadAgent(t, s, "dsh", "model")
	detail, err := s.CreateThread(ctx, threadInput(project, "create"))
	if err != nil {
		t.Fatal(err)
	}
	start := make(chan struct{})
	registrationResult := make(chan error, 1)
	publicationResult := make(chan struct {
		post Post
		err  error
	}, 1)
	go func() {
		<-start
		_, err := s.CreateAgent(ctx, AgentInput{Name: "dsh-anna", EngineID: "dsh"})
		registrationResult <- err
	}()
	go func() {
		<-start
		post, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "invite", Body: "@dsh 处理"})
		publicationResult <- struct {
			post Post
			err  error
		}{post, err}
	}()
	close(start)
	registrationErr := <-registrationResult
	publication := <-publicationResult
	if publication.err != nil || publication.post.Work == nil {
		t.Fatal(publication)
	}
	if registrationErr == nil {
		if publication.post.Work.ParticipantName == "dsh-anna" {
			t.Fatal("registration and invitation claimed the same name")
		}
	} else {
		requireCode(t, registrationErr, "conflict")
		if publication.post.Work.ParticipantName != "dsh-anna" {
			t.Fatal("registration was refused without the participant occupying that name", publication.post)
		}
	}
}
