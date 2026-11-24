package project

import (
	"database/sql"
	"encoding/json"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func activePost(run Run, requestID, body string) p.AgentPostRequest {
	return p.AgentPostRequest{RequestID: requestID, CommandID: run.Dispatch.CommandID, Execution: run.Dispatch.Execution, InstanceID: "instance-" + run.ID, Body: body}
}

func receivePost(t *testing.T, s *Service, messageID string, request p.AgentPostRequest) p.AgentPostResult {
	t.Helper()
	result, err := s.AcceptPostRequest(testUserContext(), "node", messageID, request)
	if err != nil {
		t.Fatal(err)
	}
	if err := result.Validate(); err != nil {
		t.Fatal(err)
	}
	return result
}

func TestActivePostsKeepOriginalWorkAndPublishEachOperationOnce(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	accept(t, s, "started", event(run, 1, p.ActivityStarted))
	before, _ := s.Session(ctx, run.Dispatch.Execution.SessionID)
	request := activePost(run, "handoff", "@helper 接下来评审")
	first := receivePost(t, s, "post-1", request)
	for _, frame := range []string{"post-1", "post-copy"} {
		if duplicate := receivePost(t, s, frame, request); !reflect.DeepEqual(first, duplicate) {
			t.Fatal(first, duplicate)
		}
	}
	request.RequestID = "another-operation"
	second := receivePost(t, s, "post-2", request)
	thread, _ := s.Thread(ctx, detail.Thread.ID)
	loaded, _ := s.Run(ctx, run.ID)
	after, _ := s.Session(ctx, run.Dispatch.Execution.SessionID)
	if first.PostID == "" || first.PostID == second.PostID || len(thread.Posts) != 3 || len(thread.Participants) != 3 || thread.Posts[1].Author.ID != run.Dispatch.Execution.AgentID || thread.Posts[2].Author.Name != detail.Participants[0].Name {
		t.Fatal(first, second, thread)
	}
	if thread.Posts[0].Work.State != "running" || thread.Posts[1].Work.State != "queued" || thread.Posts[1].Work.Sequence != 2 || thread.Posts[2].Work.Sequence != 3 || !loaded.NodeHeld || !loaded.ThreadHeld || loaded.Result != nil || before.LastPostSequence != after.LastPostSequence {
		t.Fatal("active publication changed original execution", loaded, thread, before, after)
	}
	if next, err := s.ClaimNextRun(ctx, registration); err != nil || next != nil {
		t.Fatal("published progress released the Thread", next, err)
	}
}

func TestActivePostRejectionIsDurableAndDoesNotCreateCorrectionWork(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	for index, body := range []string{"", "  ", "@unknown", "@helper @helper"} {
		request := activePost(run, string(rune('a'+index)), body)
		first := receivePost(t, s, "bad-"+request.RequestID, request)
		duplicate := receivePost(t, s, "repeat-"+request.RequestID, request)
		if first.PostID != "" || first.Failure == nil || first.Failure.Code != "invalid_argument" || !reflect.DeepEqual(first, duplicate) {
			t.Fatal(first, duplicate)
		}
		request.Body = "已修正"
		if _, err := s.AcceptPostRequest(ctx, "node", "changed-"+request.RequestID, request); err == nil {
			t.Fatal("reused rejected operation identity with new content")
		}
	}
	thread, _ := s.Thread(ctx, detail.Thread.ID)
	loaded, _ := s.Run(ctx, run.ID)
	session, _ := s.Session(ctx, run.Dispatch.Execution.SessionID)
	if len(thread.Posts) != 1 || len(thread.Participants) != 1 || thread.Posts[0].Work.State != "dispatching" || thread.Posts[0].Work.PendingFeedbackFor != "" || loaded.PublicationFailure != nil || loaded.InputAccepted || session.LastPostSequence != 0 || loaded.InstanceID != "instance-"+run.ID {
		t.Fatal("tool rejection mutated collaboration or acceptance", thread, loaded, session)
	}
	result := receivePost(t, s, "fixed", activePost(run, "fixed", "已修正"))
	if result.PostID == "" || result.Failure != nil {
		t.Fatal(result)
	}
}

func TestActivePostProvesSessionMayExistWithoutAcceptingBackground(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	// Exercise the tool's independent evidence, without relying on the sender's
	// conservative MayExist mark or any accepted/started/opened receipt.
	if err := s.change(ctx, func(tx *sql.Tx) error {
		session, err := one[Session](ctx, tx, "select body from session where id=?", run.Dispatch.Execution.SessionID)
		if err != nil {
			return err
		}
		session.MayExist = false
		return saveSession(ctx, tx, session)
	}); err != nil {
		t.Fatal(err)
	}
	receivePost(t, s, "tool-only", activePost(run, "progress", "工作中的进展"))
	session, _ := s.Session(ctx, run.Dispatch.Execution.SessionID)
	loaded, _ := s.Run(ctx, run.ID)
	if !session.MayExist || session.Handle != nil || session.LastPostSequence != 0 || loaded.InputAccepted {
		t.Fatal("tool evidence changed input acceptance or lost native identity", session, loaded)
	}
	failed := terminal(run, 1, p.Failed)
	failed.Stop = provenStop()
	accept(t, s, "failed", failed)
	continued, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "continue", Mention: participantMention(detail.Participants[0].ID), Body: "继续"})
	if err != nil {
		t.Fatal(err)
	}
	if next, err := s.ClaimNextRun(ctx, registration); err != nil || next != nil {
		t.Fatal("old name created a replacement native session", next, err)
	}
	thread, _ := s.Thread(ctx, detail.Thread.ID)
	for _, post := range thread.Posts {
		if post.ID == continued.ID && (post.Work.State != "failed" || post.Work.Failure == nil || post.Work.Failure.Code != "session_unavailable") {
			t.Fatal(post)
		}
	}
}

func TestActivePostDatabaseFailureRollsBackPublicationAndDecision(t *testing.T) {
	for _, body := range []string{"@helper 新邀请", "@unknown"} {
		t.Run(body, func(t *testing.T) {
			ctx := testUserContext()
			s := testStore(t, ":memory:")
			project, registration := executionProject(t, s)
			detail := executionThread(t, s, project, "first")
			run := claim(t, s, registration)
			sent(t, s, run)
			if _, err := s.db.Exec("create trigger reject_post_operation before insert on agent_post_operation begin select raise(abort,'injected'); end"); err != nil {
				t.Fatal(err)
			}
			request := activePost(run, "operation", body)
			if result, err := s.AcceptPostRequest(ctx, "node", "post-frame", request); err == nil || result.PostID != "" || result.Failure != nil {
				t.Fatal("failed transaction returned a decision", result, err)
			}
			thread, _ := s.Thread(ctx, detail.Thread.ID)
			loaded, _ := s.Run(ctx, run.ID)
			var messages, operations int
			if err := s.db.QueryRow("select count(*) from execution_message where message_id='post-frame'").Scan(&messages); err != nil {
				t.Fatal(err)
			}
			if err := s.db.QueryRow("select count(*) from agent_post_operation").Scan(&operations); err != nil {
				t.Fatal(err)
			}
			if len(thread.Posts) != 1 || len(thread.Participants) != 1 || loaded.InstanceID != "" || operations != 0 || messages != 0 {
				t.Fatal("partial post transaction", thread, loaded, operations, messages)
			}
			if _, err := s.db.Exec("drop trigger reject_post_operation"); err != nil {
				t.Fatal(err)
			}
			result := receivePost(t, s, "post-frame", request)
			if body == "@unknown" && result.Failure == nil || body != "@unknown" && result.PostID == "" {
				t.Fatal(result)
			}
		})
	}
}

func TestLateActivePostSurvivesTerminalRestartAndNewerWork(t *testing.T) {
	ctx := testUserContext()
	filename := filepath.Join(t.TempDir(), "active-post.db")
	s := testStore(t, filename)
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	queued, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "queued", Mention: registeredMention(t, s, "helper"), Body: "排队项"})
	if err != nil {
		t.Fatal(err)
	}
	run := claim(t, s, registration)
	sent(t, s, run)
	result := final(run, "最终回复")
	result.Stop = provenStop()
	accept(t, s, "terminal", result)
	next := claim(t, s, registration)
	if next.WorkID != queued.Work.ID {
		t.Fatal(next)
	}
	request := activePost(run, "late", "@helper 离线前已经提交的邀请")
	decision := receivePost(t, s, "late-request", request)
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = testStore(t, filename)
	duplicate := receivePost(t, s, "replayed-request", request)
	if !reflect.DeepEqual(decision, duplicate) {
		t.Fatal("restart changed stored decision", decision, duplicate)
	}
	thread, _ := s.Thread(ctx, detail.Thread.ID)
	oldRun, _ := s.Run(ctx, run.ID)
	newRun, _ := s.Run(ctx, next.ID)
	if len(thread.Posts) != 4 || thread.Posts[0].Work.State != "completed" || thread.Posts[1].Work.State != "dispatching" || thread.Posts[3].Work.Sequence != 3 || oldRun.ThreadHeld || !newRun.ThreadHeld || thread.Posts[3].Author.ID != run.Dispatch.Execution.AgentID {
		t.Fatal("late publication changed newer Work", thread, oldRun, newRun)
	}
}

func TestActivePostRejectsChangedIdentityAndSharedFrame(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	request := activePost(run, "original", "正文")
	if _, err := s.AcceptPostRequest(ctx, "node", "unsent", request); err == nil {
		t.Fatal("unsent Run published")
	}
	sent(t, s, run)
	receivePost(t, s, "post-frame", request)
	for _, change := range []func(*p.AgentPostRequest){
		func(r *p.AgentPostRequest) { r.Body = "不同正文" },
		func(r *p.AgentPostRequest) { r.CommandID = "other" },
		func(r *p.AgentPostRequest) { r.Execution.ActivityID = "other" },
		func(r *p.AgentPostRequest) { r.Execution.AgentID = "other" },
		func(r *p.AgentPostRequest) { r.Execution.SessionID = "other" },
		func(r *p.AgentPostRequest) { r.InstanceID = "other" },
	} {
		changed := request
		change(&changed)
		if _, err := s.AcceptPostRequest(ctx, "node", "changed", changed); err == nil {
			t.Fatal("changed operation identity accepted", changed)
		}
	}
	if _, err := s.AcceptPostRequest(ctx, "another-node", "wrong-node", request); err == nil {
		t.Fatal("foreign authenticated node published")
	}
	if err := s.AcceptExecutionFact(ctx, "node", "post-frame", event(run, 1, p.ActivityStarted)); err == nil {
		t.Fatal("same frame used for another execution fact")
	}
	request.RequestID = "new"
	if _, err := s.AcceptPostRequest(ctx, "node", "post-frame", request); err == nil {
		t.Fatal("same frame used for another post operation")
	}
	thread, _ := s.Thread(ctx, detail.Thread.ID)
	if len(thread.Posts) != 2 {
		t.Fatal(thread)
	}
}

func TestToolInstructionsAndMentionTargetsAreFrozenWithInput(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	var input struct {
		Tools          map[string]map[string]string `json:"tools"`
		MentionTargets []Mention                    `json:"mentionTargets"`
	}
	if err := json.Unmarshal([]byte(run.Dispatch.Input), &input); err != nil {
		t.Fatal(err)
	}
	if instructions := input.Tools["post"]["instructions"]; !strings.Contains(instructions, "AMADEUS_POST_COMMAND") || !strings.Contains(instructions, "AMADEUS_INVOCATION_FILE") || !strings.Contains(instructions, "--id") || !strings.Contains(instructions, "$env:") {
		t.Fatal(input)
	}
	if !reflect.DeepEqual(input.MentionTargets, []Mention{{Kind: "registered_agent", ID: run.RegisteredAgentID, Name: "helper"}, {Kind: "participant", ID: detail.Participants[0].ID, Name: detail.Participants[0].Name}}) {
		t.Fatal(input.MentionTargets)
	}
	if _, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "next", Mention: registeredMention(t, s, "helper"), Body: "新参与者"}); err != nil {
		t.Fatal(err)
	}
	loaded, _ := s.Run(ctx, run.ID)
	if loaded.Dispatch.Input != run.Dispatch.Input {
		t.Fatal("later participants changed frozen tool input")
	}
}

func TestReplayedAgentPublicationsUseOnlyUniqueTargetsFromOriginalRun(t *testing.T) {
	for _, test := range []struct {
		name, target, failure string
	}{
		{"own registration", "helper", ""},
		{"another member's registration", "bob-helper", "invalid_argument"},
		{"matching registration and participant", "helper-anna", "conflict"},
		{"registered after claim", "late-helper", "invalid_argument"},
	} {
		t.Run(test.name, func(t *testing.T) {
			ctx := testUserContext()
			filename := filepath.Join(t.TempDir(), "publication.db")
			s := testStore(t, filename)
			project, registration := executionProject(t, s)
			detail := executionThread(t, s, project, "invite")
			if test.target == "helper-anna" {
				if name := detail.Participants[0].Name; name != test.target {
					t.Fatalf("expected participant name %q, got %q", test.target, name)
				}
				registerThreadAgent(t, s, test.target, "")
			}
			bob, err := s.CreateAccount(ctx, "bob", "Bob")
			if err != nil {
				t.Fatal(err)
			}
			if _, err := s.AdminAddProjectMember(ctx, project.ID, bob.Login); err != nil {
				t.Fatal(err)
			}
			bobCtx := WithUser(ctx, bob.User)
			if err := s.EnrollNode(bobCtx, "bob-node", "Bob", strings.Repeat("b", 32)); err != nil {
				t.Fatal(err)
			}
			if _, err := s.CreateAgent(bobCtx, AgentInput{NodeID: "bob-node", Name: "bob-helper", EngineID: "fake"}); err != nil {
				t.Fatal(err)
			}
			run := claim(t, s, registration)
			sent(t, s, run)
			for _, target := range run.MentionTargets {
				if target.Name == "bob-helper" {
					t.Fatal("another member's registration was sent to the node", target)
				}
			}
			if test.target == "late-helper" {
				registerThreadAgent(t, s, test.target, "")
			}
			if err := s.Close(); err != nil {
				t.Fatal(err)
			}
			s = testStore(t, filename)
			body := "@" + test.target + " 接续"
			accept(t, s, "final", final(run, body))
			activity := receivePost(t, s, "late-tool", activePost(run, "tool", body))
			completed, err := s.Run(ctx, run.ID)
			if err != nil {
				t.Fatal(err)
			}
			view, err := s.Thread(ctx, detail.Thread.ID)
			if err != nil {
				t.Fatal(err)
			}
			if test.failure != "" {
				if activity.Failure == nil || activity.Failure.Code != test.failure || completed.PublicationFailure == nil || completed.PublicationFailure.Code != test.failure || len(view.Posts) != 1 {
					t.Fatal(activity, completed, view)
				}
				return
			}
			if activity.PostID == "" || completed.FinalPostID == "" || len(view.Posts) != 3 {
				t.Fatal(activity, completed, view)
			}
			for _, post := range view.Posts[1:] {
				if post.Work == nil || post.Work.InitiatorID != testUser.ID || post.Author.ID != detail.Participants[0].ID {
					t.Fatal("Agent publication lost its original author or initiator", post)
				}
			}
		})
	}
}
