package collaboration

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/collaboration/project"
	"github.com/coder/websocket"
)

func prepareThreadFixture(t *testing.T, ctx context.Context, store *project.Service, detail project.ThreadDetail, cwd string) {
	t.Helper()
	if len(detail.Workspaces) != 1 {
		t.Fatalf("expected one queued workspace, got %+v", detail.Workspaces)
	}
	workspace := detail.Workspaces[0]
	locations, err := store.PendingProjectLocations(ctx, workspace.NodeID)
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
		result := p.ProjectPrepared{CommandID: request.CommandID, NodeID: request.NodeID, ProjectID: request.ProjectID, State: "ready", Directory: "/repo", Git: true}
		if err := store.AcceptProjectLocationResult(ctx, request.NodeID, "prepared-"+request.CommandID, result); err != nil {
			t.Fatal(err)
		}
	}
	requests, err := store.PendingWorkspaceRequests(ctx, p.Register{NodeID: workspace.NodeID})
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
		result := p.WorkspacePrepared{CommandID: request.CommandID, NodeID: request.NodeID, ProjectID: request.ProjectID, WorkspaceID: request.WorkspaceID, Repository: request.Repository, State: "ready", Cwd: cwd, BaseRevision: "revision"}
		if err := store.AcceptWorkspaceResult(ctx, request.NodeID, "prepared-"+request.CommandID, result); err != nil {
			t.Fatal(err)
		}
		return
	}
	t.Fatalf("workspace %s has no pending preparation request", workspace.ID)
}

func TestWorkspaceConnectionPersistsResultsBeforeAcknowledgement(t *testing.T) {
	store, server, user := testAPI(t)
	ctx, cancel := context.WithTimeout(project.WithUser(context.Background(), user), 8*time.Second)
	defer cancel()
	token := strings.Repeat("t", 32)
	if err := store.EnrollNode(ctx, "node", "Local", token); err != nil {
		t.Fatal(err)
	}
	created, err := store.CreateProject(ctx, project.ProjectInput{Name: "A"})
	if err != nil {
		t.Fatal(err)
	}
	var agent project.RegisteredAgent
	call(t, server, "POST", "/api/agents", `{"name":"helper","engineId":"fake","nodeId":"node"}`, 201, &agent)
	var detail project.ThreadDetail
	call(t, server, "POST", "/api/threads", `{"clientId":"create","title":"标题","projectId":"`+created.ID+`","body":"准备执行","mention":{"kind":"registered_agent","id":"`+agent.ID+`"}}`, 201, &detail)
	if len(detail.Workspaces) != 1 || detail.Workspaces[0].State != "queued" {
		t.Fatal(detail.Workspaces)
	}
	connect := func() *websocket.Conn {
		t.Helper()
		conn, _, err := websocket.Dial(ctx, strings.Replace(server.URL, "http", "ws", 1)+"/ws/amadeusd", &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": {"Bearer " + token}, "X-Amadeus-Node": {"node"}}})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { conn.CloseNow() })
		registration := p.Register{NodeID: "node", Name: "Local", Version: "test", MaxConcurrent: 1, Engines: []p.EngineRegistration{}}
		data, err := p.Encode("register", registration)
		if err != nil {
			t.Fatal(err)
		}
		if err := conn.Write(ctx, websocket.MessageText, data); err != nil {
			t.Fatal(err)
		}
		return conn
	}
	read := func(conn *websocket.Conn) p.Frame {
		t.Helper()
		_, data, err := conn.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		frame, err := p.Decode(data)
		if err != nil {
			t.Fatal(err)
		}
		return frame
	}
	writeResult := func(conn *websocket.Conn, messageID string, result p.Message) {
		t.Helper()
		data, err := p.Encode(messageID, result)
		if err != nil {
			t.Fatal(err)
		}
		if err := conn.Write(ctx, websocket.MessageText, data); err != nil {
			t.Fatal(err)
		}
	}
	conn := connect()
	location, ok := read(conn).Message.(*p.PrepareProject)
	if !ok || location.NodeID != "node" || location.ProjectID != created.ID {
		t.Fatal("did not receive the project directory preparation", location)
	}
	writeResult(conn, "project-prepared", p.ProjectPrepared{CommandID: location.CommandID, NodeID: location.NodeID, ProjectID: location.ProjectID, State: "ready", Directory: "/repo", Git: true})
	if ack, ok := read(conn).Message.(*p.Ack); !ok || ack.MessageID != "project-prepared" || ack.NodeID != "node" {
		t.Fatal("missing committed project directory acknowledgment", ack)
	}
	var locations []project.ProjectLocation
	call(t, server, "GET", "/api/projects/"+created.ID+"/locations", "", 200, &locations)
	if len(locations) != 1 || locations[0].ResolvedPath != "/repo" || locations[0].State != "ready" {
		t.Fatal("project directory acknowledgment preceded durable state", locations)
	}
	frame := read(conn)
	request, ok := frame.Message.(*p.PrepareWorkspace)
	if !ok || request.ThreadID != detail.Thread.ID || request.WorkspaceID != detail.Workspaces[0].ID || request.CommandID != detail.Workspaces[0].CommandID || request.Repository != "/repo" {
		t.Fatal("did not receive independent preparation", frame)
	}
	result := p.WorkspacePrepared{CommandID: request.CommandID, NodeID: request.NodeID, ProjectID: request.ProjectID, WorkspaceID: request.WorkspaceID, Repository: request.Repository, State: "failed", Failure: &p.Failure{Code: "git_error", Message: "not a Git repository"}}
	wrong := result
	wrong.NodeID = "other-node"
	writeResult(conn, "wrong-node", wrong)
	if _, _, err := conn.Read(ctx); err == nil {
		t.Fatal("wrong-node result was acknowledged")
	}
	conn.CloseNow()
	conn = connect()
	repeated := read(conn).Message.(*p.PrepareWorkspace)
	if *repeated != *request {
		t.Fatal("reconnection changed preparation identity", repeated, request)
	}
	writeResult(conn, "failed-result", result)
	ack, ok := read(conn).Message.(*p.Ack)
	if !ok || ack.MessageID != "failed-result" || ack.NodeID != "node" {
		t.Fatal("missing durable result acknowledgement", ack)
	}
	var saved project.ThreadDetail
	call(t, server, "GET", "/api/threads/"+detail.Thread.ID, "", 200, &saved)
	if len(saved.Workspaces) != 1 || saved.Workspaces[0].State != "failed" || saved.Workspaces[0].Failure == nil || len(saved.Posts) != 1 {
		t.Fatal("ack preceded saved result", saved)
	}
	endpoint := "/api/threads/" + detail.Thread.ID + "/workspace/retry"
	call(t, server, "POST", endpoint, `{}`, 400, nil)
	call(t, server, "POST", endpoint, `{"commandId":"unknown","nodeId":"node"}`, 409, nil)
	call(t, server, "POST", endpoint, `{"commandId":"`+request.CommandID+`","nodeId":"node","author":"forged"}`, 400, nil)
	var retried, duplicate project.Workspace
	call(t, server, "POST", endpoint, `{"commandId":"`+request.CommandID+`","nodeId":"node"}`, 200, &retried)
	call(t, server, "POST", endpoint, `{"commandId":"`+request.CommandID+`","nodeId":"node"}`, 200, &duplicate)
	if retried.CommandID == request.CommandID || retried.CommandID != duplicate.CommandID || retried.ID != request.WorkspaceID {
		t.Fatal(retried, duplicate)
	}
	next := read(conn).Message.(*p.PrepareWorkspace)
	if next.CommandID != retried.CommandID || next.WorkspaceID != request.WorkspaceID {
		t.Fatal(next)
	}
	// Old terminal facts still receive their original acknowledgement without
	// changing the new attempt, including when its prior ack was lost.
	writeResult(conn, "failed-result", result)
	if ack := read(conn).Message.(*p.Ack); ack.MessageID != "failed-result" {
		t.Fatal(ack)
	}
	call(t, server, "GET", "/api/threads/"+detail.Thread.ID, "", 200, &saved)
	if saved.Workspaces[0].CommandID != next.CommandID || saved.Workspaces[0].State != "preparing" {
		t.Fatal("late fact overwrote retry", saved.Workspaces[0])
	}
	ready := p.WorkspacePrepared{CommandID: next.CommandID, NodeID: next.NodeID, ProjectID: next.ProjectID, WorkspaceID: next.WorkspaceID, Repository: next.Repository, State: "ready", Cwd: "/repo/.amadeus/worktrees/stable", BaseRevision: "0123456789012345678901234567890123456789"}
	writeResult(conn, "ready-result", ready)
	if ack := read(conn).Message.(*p.Ack); ack.MessageID != "ready-result" {
		t.Fatal(ack)
	}
	call(t, server, "GET", "/api/threads/"+detail.Thread.ID, "", 200, &saved)
	if saved.Workspaces[0].State != "ready" || saved.Workspaces[0].Cwd != ready.Cwd || saved.Workspaces[0].BaseRevision != ready.BaseRevision || len(saved.Posts) != 1 || len(saved.Participants) != 1 || saved.Posts[0].Work == nil || saved.Posts[0].Work.State != "queued" {
		t.Fatal(saved)
	}
}
