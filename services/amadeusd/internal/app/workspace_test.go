package app

import (
	"context"
	"strings"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/app/project"
)

func prepareThreadFixture(t *testing.T, ctx context.Context, store *project.Service, detail project.ThreadDetail, cwd string) {
	t.Helper()
	if detail.Workspace == nil {
		t.Fatalf("expected one queued workspace, got %+v", detail.Workspace)
	}
	workspace := detail.Workspace
	locations, err := store.PendingProjectLocations(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, request := range locations {
		if request.ProjectID != workspace.ProjectID {
			continue
		}
		if dispatched, err := store.MarkProjectLocationDispatched(ctx, request); err != nil || !dispatched {
			t.Fatal(dispatched, err)
		}
		result := p.ProjectPrepared{CommandID: request.CommandID, ProjectID: request.ProjectID, State: "ready", Directory: "/repo", Git: true}
		if err := store.AcceptProjectLocationResult(ctx, "prepared-"+request.CommandID, result); err != nil {
			t.Fatal(err)
		}
	}
	requests, err := store.PendingWorkspaceRequests(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, request := range requests {
		if request.WorkspaceID != workspace.ID {
			continue
		}
		if dispatched, err := store.MarkWorkspaceDispatched(ctx, request); err != nil || !dispatched {
			t.Fatal(dispatched, err)
		}
		result := p.WorkspacePrepared{CommandID: request.CommandID, ProjectID: request.ProjectID, WorkspaceID: request.WorkspaceID, Repository: request.Repository, State: "ready", Cwd: cwd, BaseRevision: "revision"}
		if err := store.AcceptWorkspaceResult(ctx, "prepared-"+request.CommandID, result); err != nil {
			t.Fatal(err)
		}
		return
	}
	t.Fatalf("workspace %s has no pending preparation request", workspace.ID)
}

func TestWorkspaceConnectionCommitsResultsWithOutboxDeletion(t *testing.T) {
	api, server, db := testExecutionAPI(t)
	store, user := api.projects, api.local
	ctx, cancel := context.WithTimeout(project.WithUser(context.Background(), user), 8*time.Second)
	defer cancel()
	created, err := store.CreateProject(ctx, project.ProjectInput{Name: "A", Path: "/repo"})
	if err != nil {
		t.Fatal(err)
	}
	var agent project.RegisteredAgent
	call(t, server, "POST", "/api/agents", `{"name":"helper","engineId":"fake"}`, 201, &agent)
	var detail project.ThreadDetail
	call(t, server, "POST", "/api/threads", `{"clientId":"create","title":"标题","projectId":"`+created.ID+`","body":"准备执行","mention":{"kind":"registered_agent","id":"`+agent.ID+`"}}`, 201, &detail)
	if detail.Workspace == nil || detail.Workspace.State != "queued" {
		t.Fatal(detail.Workspace)
	}
	wire := connectExecution(t, ctx, api, db, 1, nil)
	location, ok := wire.readFrame().Message.(*p.PrepareProject)
	if !ok || location.ProjectID != created.ID || location.Directory != "/repo" {
		t.Fatal("did not receive the project directory preparation", location)
	}
	wire.publishFact("project-prepared", p.ProjectPrepared{CommandID: location.CommandID, ProjectID: location.ProjectID, State: "ready", Directory: "/repo", Git: true})
	var directory project.ProjectDirectory
	call(t, server, "GET", "/api/projects/"+created.ID+"/directory", "", 200, &directory)
	if directory.ResolvedPath != "/repo" || directory.State != "ready" {
		t.Fatal("project directory dequeued without committing the result", directory)
	}
	frame := wire.readFrame()
	request, ok := frame.Message.(*p.PrepareWorkspace)
	if !ok || request.ThreadID != detail.Thread.ID || request.WorkspaceID != detail.Workspace.ID || request.CommandID != detail.Workspace.CommandID || request.Repository != "/repo" {
		t.Fatal("did not receive independent preparation", frame)
	}
	result := p.WorkspacePrepared{CommandID: request.CommandID, ProjectID: request.ProjectID, WorkspaceID: request.WorkspaceID, Repository: request.Repository, State: "failed", Failure: &p.Failure{Code: "git_error", Message: "not a Git repository"}}
	wrong := result
	wrong.WorkspaceID = "other-workspace"
	wire.persistFact("wrong-workspace", wrong)
	wire.send("wrong-workspace", wrong)
	wire.expectRejection()
	if !wire.pending("wrong-workspace") {
		t.Fatal("invalid result removed from the pending queue")
	}
	wire = connectExecution(t, ctx, api, db, 1, nil)
	repeated := wire.readFrame().Message.(*p.PrepareWorkspace)
	if *repeated != *request {
		t.Fatal("reconnection changed preparation identity", repeated, request)
	}
	if _, err := db.Exec(`create trigger fail_workspace_dequeue before delete on outbox
		when old.id='failed-result' begin select raise(abort,'injected dequeue failure'); end`); err != nil {
		t.Fatal(err)
	}
	wire.persistFact("failed-result", result)
	wire.send("failed-result", result)
	wire.expectRejection()
	if !strings.Contains(wire.err.Error(), "injected dequeue failure") || !wire.pending("failed-result") {
		t.Fatal("failed dequeue lost the pending result", wire.err)
	}
	var saved project.ThreadDetail
	call(t, server, "GET", "/api/threads/"+detail.Thread.ID, "", 200, &saved)
	if saved.Workspace.State != "preparing" || saved.Workspace.Failure != nil {
		t.Fatal("failed dequeue committed the workspace result", saved.Workspace)
	}
	if _, err := db.Exec("drop trigger fail_workspace_dequeue"); err != nil {
		t.Fatal(err)
	}
	wire = connectExecution(t, ctx, api, db, 1, nil)
	replayed, ok := wire.readFrame().Message.(*p.PrepareWorkspace)
	if !ok || *replayed != *request {
		t.Fatal("reconnection did not replay the original preparation", replayed, request)
	}
	wire.send("failed-result", result)
	wire.awaitConsumed("failed-result")
	call(t, server, "GET", "/api/threads/"+detail.Thread.ID, "", 200, &saved)
	if saved.Workspace == nil || saved.Workspace.State != "failed" || saved.Workspace.Failure == nil || len(saved.Posts) != 1 {
		t.Fatal("workspace result dequeued without committing the failure", saved)
	}
	endpoint := "/api/threads/" + detail.Thread.ID + "/workspace/retry"
	call(t, server, "POST", endpoint, `{}`, 400, nil)
	call(t, server, "POST", endpoint, `{"commandId":"unknown"}`, 409, nil)
	call(t, server, "POST", endpoint, `{"commandId":"`+request.CommandID+`","nodeId":"local-node"}`, 400, nil)
	call(t, server, "POST", endpoint, `{"commandId":"`+request.CommandID+`","author":"forged"}`, 400, nil)
	var retried, duplicate project.Workspace
	call(t, server, "POST", endpoint, `{"commandId":"`+request.CommandID+`"}`, 200, &retried)
	call(t, server, "POST", endpoint, `{"commandId":"`+request.CommandID+`"}`, 200, &duplicate)
	if retried.CommandID == request.CommandID || retried.CommandID != duplicate.CommandID || retried.ID != request.WorkspaceID {
		t.Fatal(retried, duplicate)
	}
	next := wire.readFrame().Message.(*p.PrepareWorkspace)
	if next.CommandID != retried.CommandID || next.WorkspaceID != request.WorkspaceID {
		t.Fatal(next)
	}
	// A repeated old result drains without changing the new attempt.
	wire.publishFact("failed-result", result)
	call(t, server, "GET", "/api/threads/"+detail.Thread.ID, "", 200, &saved)
	if saved.Workspace.CommandID != next.CommandID || saved.Workspace.State != "preparing" {
		t.Fatal("late fact overwrote retry", saved.Workspace)
	}
	ready := p.WorkspacePrepared{CommandID: next.CommandID, ProjectID: next.ProjectID, WorkspaceID: next.WorkspaceID, Repository: next.Repository, State: "ready", Cwd: "/repo/.amadeus/worktrees/stable", BaseRevision: "0123456789012345678901234567890123456789"}
	wire.publishFact("ready-result", ready)
	call(t, server, "GET", "/api/threads/"+detail.Thread.ID, "", 200, &saved)
	if saved.Workspace.State != "ready" || saved.Workspace.Cwd != ready.Cwd || saved.Workspace.BaseRevision != ready.BaseRevision || len(saved.Posts) != 1 || len(saved.ThreadAgents) != 1 || saved.Posts[0].Work == nil || saved.Posts[0].Work.State != "queued" {
		t.Fatal(saved)
	}
}
