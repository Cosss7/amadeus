package project

import (
	"path/filepath"
	"reflect"
	"sync"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func workspaceResult(request p.PrepareWorkspace, state string) p.WorkspacePrepared {
	result := p.WorkspacePrepared{CommandID: request.CommandID, NodeID: request.NodeID, ProjectID: request.ProjectID, WorkspaceID: request.WorkspaceID, Repository: request.Repository, State: state}
	if state == "ready" {
		result.Cwd, result.BaseRevision = "/repo/.amadeus/worktrees/stable", "0123456789012345678901234567890123456789"
	} else {
		result.Failure = &p.Failure{Code: "workspace_unavailable", Message: "not a Git repository"}
	}
	return result
}

func readyTestDirectory(t *testing.T, s *projectFixture, nodeID, projectID string) {
	t.Helper()
	ctx := testUserContext()
	requests, err := s.PendingProjectLocations(ctx, nodeID)
	if err != nil {
		t.Fatal(err)
	}
	for _, request := range requests {
		if request.ProjectID != projectID {
			continue
		}
		if marked, err := s.MarkProjectLocationDispatched(ctx, request); err != nil || !marked {
			t.Fatal(marked, err)
		}
		result := p.ProjectPrepared{CommandID: request.CommandID, NodeID: nodeID, ProjectID: projectID, State: "ready", Directory: "/repo", Git: true}
		if err := s.AcceptProjectLocationResult(ctx, nodeID, "result-"+request.CommandID, result); err != nil {
			t.Fatal(err)
		}
	}
}

func pendingTestWorkspace(t *testing.T, s *projectFixture, detail ThreadDetail) p.PrepareWorkspace {
	t.Helper()
	workspace := detail.Workspaces[0]
	readyTestDirectory(t, s, workspace.NodeID, workspace.ProjectID)
	requests, err := s.PendingWorkspaceRequests(testUserContext(), p.Register{NodeID: workspace.NodeID})
	if err != nil {
		t.Fatal(err)
	}
	for _, request := range requests {
		if request.WorkspaceID == workspace.ID {
			return request
		}
	}
	t.Fatalf("no request for workspace %s", workspace.ID)
	return p.PrepareWorkspace{}
}

func TestWorkspacePreparationStartsOnFirstWorkAndIsDurable(t *testing.T) {
	ctx := testUserContext()
	filename := filepath.Join(t.TempDir(), "workspace.db")
	s := testStore(t, filename)
	project := threadProject(t, s)
	if _, err := s.CreateAgent(ctx, AgentInput{NodeID: "offline", Name: "helper", EngineID: "fake"}); err != nil {
		t.Fatal(err)
	}
	input := threadInput(project, "ordinary-thread")
	detail, err := s.CreateThread(ctx, input)
	if err != nil {
		t.Fatal(err)
	}
	if len(detail.Workspaces) != 0 || len(detail.Participants) != 0 || detail.Posts[0].Work != nil {
		t.Fatal("ordinary Thread unexpectedly prepared a workspace", detail)
	}
	registration := p.Register{NodeID: "offline"}
	if requests, err := s.PendingWorkspaceRequests(ctx, registration); err != nil || len(requests) != 0 {
		t.Fatal("ordinary Thread queued preparation", requests, err)
	}
	reply, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "first-work", Mention: registeredMention(t, s, "helper"), Body: "work"})
	if err != nil || reply.Work == nil {
		t.Fatal("first Work could not be submitted", reply, err)
	}
	detail, err = s.Thread(ctx, detail.Thread.ID)
	if err != nil {
		t.Fatal(err)
	}
	w := detail.Workspaces[0]
	if w.ID == "" || w.ThreadID != detail.Thread.ID || w.State != "queued" || w.NodeID != registration.NodeID || w.Repository != "" {
		t.Fatal("first Work did not queue preparation", detail)
	}
	requests, err := s.PendingWorkspaceRequests(ctx, registration)
	if err != nil || len(requests) != 0 {
		t.Fatal("unprepared directory should keep workspace pending", requests, err)
	}
	request := pendingTestWorkspace(t, s, detail)
	result := workspaceResult(request, "ready")
	requireCode(t, s.AcceptWorkspaceResult(ctx, "offline", "result-1", result), "conflict")
	if sent, err := s.MarkWorkspaceDispatched(ctx, request); err != nil || !sent {
		t.Fatal(sent, err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = testStore(t, filename)
	requests, err = s.PendingWorkspaceRequests(ctx, registration)
	if err != nil || !reflect.DeepEqual(requests, []p.PrepareWorkspace{request}) {
		t.Fatal("restart changed pending command", requests, err)
	}
	wrong := result
	wrong.Repository = "/other"
	requireCode(t, s.AcceptWorkspaceResult(ctx, "offline", "wrong", wrong), "conflict")
	requireCode(t, s.AcceptWorkspaceResult(ctx, "other-node", "wrong", result), "conflict")
	if err := s.AcceptWorkspaceResult(ctx, "offline", "result-1", result); err != nil {
		t.Fatal(err)
	}
	loaded, err := s.CreateThread(ctx, input)
	if err != nil || loaded.Workspaces[0].State != "ready" || loaded.Workspaces[0].Cwd != result.Cwd || loaded.Workspaces[0].BaseRevision != result.BaseRevision || len(loaded.Posts) != 2 {
		t.Fatal("replay did not expose current resource", loaded, err)
	}
	if err := s.AcceptWorkspaceResult(ctx, "offline", "result-1", result); err != nil {
		t.Fatal("duplicate result was not accepted", err)
	}
	requireCode(t, s.AcceptWorkspaceResult(ctx, "offline", "other-message", result), "conflict")
	wrong = result
	wrong.Cwd = "/other"
	requireCode(t, s.AcceptWorkspaceResult(ctx, "offline", "result-1", wrong), "conflict")
	requests, err = s.PendingWorkspaceRequests(ctx, registration)
	if err != nil || len(requests) != 0 {
		t.Fatal("ready resource was dispatched again", requests, err)
	}
	if sent, err := s.MarkWorkspaceDispatched(ctx, request); err != nil || sent {
		t.Fatal("late dispatch changed ready resource", sent, err)
	}
	unchanged, err := s.RetryWorkspace(ctx, detail.Thread.ID, RetryWorkspaceInput{NodeID: "offline", CommandID: request.CommandID})
	if err != nil || !reflect.DeepEqual(unchanged, loaded.Workspaces[0]) {
		t.Fatal("retry replaced ready resource", unchanged, err)
	}
	list, err := s.Threads(ctx)
	if err != nil || len(list) != 1 || list[0].LastPost.ID != reply.ID {
		t.Fatal("preparation added formal Post", list, err)
	}
}

func TestFailedWorkspaceRetryIsIdempotentAndPreservesCollaboration(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project := threadProject(t, s)
	if _, err := s.CreateAgent(ctx, AgentInput{NodeID: "offline", Name: "helper", EngineID: "fake"}); err != nil {
		t.Fatal(err)
	}
	input := threadInput(project, "invite")
	input.Mention = registeredMention(t, s, "helper")
	input.Body = "work"
	detail, err := s.CreateThread(ctx, input)
	if err != nil {
		t.Fatal(err)
	}
	original := pendingTestWorkspace(t, s, detail)
	if _, err := s.MarkWorkspaceDispatched(ctx, original); err != nil {
		t.Fatal(err)
	}
	failure := workspaceResult(original, "failed")
	if err := s.AcceptWorkspaceResult(ctx, "offline", "failed-1", failure); err != nil {
		t.Fatal(err)
	}
	const retries = 8
	var wg sync.WaitGroup
	results := make(chan Workspace, retries)
	errors := make(chan error, retries)
	for range retries {
		wg.Add(1)
		go func() {
			defer wg.Done()
			value, err := s.RetryWorkspace(ctx, detail.Thread.ID, RetryWorkspaceInput{NodeID: "offline", CommandID: original.CommandID})
			results <- value
			errors <- err
		}()
	}
	wg.Wait()
	close(results)
	close(errors)
	for err := range errors {
		if err != nil {
			t.Fatal(err)
		}
	}
	var retry Workspace
	for value := range results {
		if retry.ID == "" {
			retry = value
		}
		if !reflect.DeepEqual(value, retry) || value.CommandID == original.CommandID || value.ID != original.WorkspaceID || value.State != "queued" || value.Failure != nil {
			t.Fatal("concurrent retry created another request", value, retry)
		}
	}
	if _, err := s.MarkWorkspaceDispatched(ctx, workspaceRequest(retry)); err != nil {
		t.Fatal(err)
	}
	if err := s.AcceptWorkspaceResult(ctx, "offline", "failed-2", workspaceResult(workspaceRequest(retry), "failed")); err != nil {
		t.Fatal(err)
	}
	stale, err := s.RetryWorkspace(ctx, detail.Thread.ID, RetryWorkspaceInput{NodeID: "offline", CommandID: original.CommandID})
	if err != nil || stale.CommandID != retry.CommandID || stale.State != "failed" {
		t.Fatal("old retry replay created a third attempt", stale, err)
	}
	if err := s.AcceptWorkspaceResult(ctx, "offline", "failed-1", failure); err != nil {
		t.Fatal("old result replay was not acknowledged", err)
	}
	loaded, err := s.Thread(ctx, detail.Thread.ID)
	if err != nil || !reflect.DeepEqual(loaded.Posts, detail.Posts) || !reflect.DeepEqual(loaded.Participants, detail.Participants) || loaded.Workspaces[0].CommandID != retry.CommandID {
		t.Fatal("failure altered collaboration or current attempt", loaded, err)
	}
	_, err = s.RetryWorkspace(ctx, detail.Thread.ID, RetryWorkspaceInput{NodeID: "offline", CommandID: "unknown"})
	requireCode(t, err, "conflict")
	_, err = s.RetryWorkspace(ctx, detail.Thread.ID, RetryWorkspaceInput{})
	requireCode(t, err, "invalid_argument")
}

func TestWorkspaceWritesAreAtomicWithCreationAndResult(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project := threadProject(t, s)
	if _, err := s.CreateAgent(ctx, AgentInput{NodeID: "offline", Name: "helper", EngineID: "fake"}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Exec("create trigger reject_workspace before insert on workspace begin select raise(abort,'injected preparation failure'); end"); err != nil {
		t.Fatal(err)
	}
	input := threadInput(project, "retry")
	input.Mention = registeredMention(t, s, "helper")
	input.Body = "work"
	if _, err := s.CreateThread(ctx, input); err == nil {
		t.Fatal("workspace insert failure was ignored")
	}
	for _, table := range []string{"thread", "post", "participant", "session", "work", "workspace", "workspace_attempt", "project_directory", "project_directory_attempt"} {
		var count int
		if err := s.db.QueryRow("select count(*) from " + table).Scan(&count); err != nil || count != 0 {
			t.Fatal("creation committed partially", table, count, err)
		}
	}
	if _, err := s.db.Exec("drop trigger reject_workspace"); err != nil {
		t.Fatal(err)
	}
	detail, err := s.CreateThread(ctx, input)
	if err != nil {
		t.Fatal(err)
	}
	request := pendingTestWorkspace(t, s, detail)
	if _, err := s.MarkWorkspaceDispatched(ctx, request); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Exec("create trigger reject_workspace_update before update on workspace begin select raise(abort,'injected result failure'); end"); err != nil {
		t.Fatal(err)
	}
	result := workspaceResult(request, "ready")
	if err := s.AcceptWorkspaceResult(ctx, "offline", "result", result); err == nil {
		t.Fatal("result persistence failure was ignored")
	}
	var committed int
	if err := s.db.QueryRow("select count(*) from workspace_attempt where result is not null").Scan(&committed); err != nil || committed != 0 {
		t.Fatal("fact committed before resource", committed, err)
	}
	if _, err := s.db.Exec("drop trigger reject_workspace_update"); err != nil {
		t.Fatal(err)
	}
	if err := s.AcceptWorkspaceResult(ctx, "offline", "result", result); err != nil {
		t.Fatal("failed fact could not be retried", err)
	}
}

func TestFirstReplyWorkAndPreparationCommitTogether(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project := threadProject(t, s)
	if _, err := s.CreateAgent(ctx, AgentInput{NodeID: "offline", Name: "helper", EngineID: "fake"}); err != nil {
		t.Fatal(err)
	}
	detail, err := s.CreateThread(ctx, threadInput(project, "ordinary"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Exec("create trigger reject_attempt before insert on workspace_attempt begin select raise(abort,'injected preparation failure'); end"); err != nil {
		t.Fatal(err)
	}
	reply := CreatePostInput{ClientID: "first-work", Mention: registeredMention(t, s, "helper"), Body: "work"}
	if _, err := s.CreatePost(ctx, detail.Thread.ID, reply); err == nil {
		t.Fatal("failed preparation did not reject the reply")
	}
	unchanged, err := s.Thread(ctx, detail.Thread.ID)
	if err != nil || !reflect.DeepEqual(unchanged, detail) {
		t.Fatal("failed reply changed Thread", unchanged, err)
	}
	for _, table := range []string{"participant", "session", "work", "workspace", "workspace_attempt", "project_directory", "project_directory_attempt"} {
		var count int
		if err := s.db.QueryRow("select count(*) from " + table).Scan(&count); err != nil || count != 0 {
			t.Fatal("reply committed partially", table, count, err)
		}
	}
	if _, err := s.db.Exec("drop trigger reject_attempt"); err != nil {
		t.Fatal(err)
	}
	first, err := s.CreatePost(ctx, detail.Thread.ID, reply)
	if err != nil || first.Work == nil {
		t.Fatal("first Work did not commit on retry", first, err)
	}
	replayed, err := s.CreatePost(ctx, detail.Thread.ID, reply)
	if err != nil || replayed.ID != first.ID || replayed.Work == nil || replayed.Work.ID != first.Work.ID {
		t.Fatal("first reply replay changed its identity", replayed, err)
	}
	if _, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "second-work", Mention: registeredMention(t, s, "helper"), Body: "next"}); err != nil {
		t.Fatal(err)
	}
	loaded, err := s.Thread(ctx, detail.Thread.ID)
	var attempts int
	if countErr := s.db.QueryRow("select count(*) from workspace_attempt").Scan(&attempts); countErr != nil || attempts != 1 || err != nil || loaded.Workspaces[0].State != "queued" || len(loaded.Posts) != 3 {
		t.Fatal("subsequent Work did not reuse the first preparation", loaded, attempts, err, countErr)
	}
}
