package main

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/control-plane/internal/project"
	"github.com/coder/websocket"
)

func TestWorkspaceConnectionPersistsResultsBeforeAcknowledgement(t *testing.T) {
	store, server, user := testAPI(t)
	ctx, cancel := context.WithTimeout(project.WithUser(context.Background(), user), 8*time.Second)
	defer cancel()
	token := strings.Repeat("t", 32)
	if err := store.EnrollNode(ctx, "node", "Local", token, true); err != nil {
		t.Fatal(err)
	}
	created, err := store.CreateProject(ctx, project.ProjectInput{Name: "A", Repository: "/repo"})
	if err != nil {
		t.Fatal(err)
	}
	call(t, server, "POST", "/api/agents", `{"name":"helper","engineId":"fake"}`, 201, nil)
	var detail project.ThreadDetail
	call(t, server, "POST", "/api/threads", `{"clientId":"create","title":"标题","projectId":"`+created.ID+`","body":"@helper 准备执行"}`, 201, &detail)
	if detail.Workspace.State != "queued" {
		t.Fatal(detail.Workspace)
	}
	connect := func() *websocket.Conn {
		t.Helper()
		conn, _, err := websocket.Dial(ctx, strings.Replace(server.URL, "http", "ws", 1)+"/ws/amadeusd", &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": {"Bearer " + token}, "X-Amadeus-Node": {"node"}}})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { conn.CloseNow() })
		registration := p.Register{NodeID: "node", Name: "Local", Version: "test", MaxConcurrent: 1, Projects: []p.ProjectAuthorization{{ID: created.ID, Repository: created.Repository}}, Engines: []p.EngineRegistration{}}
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
	writeResult := func(conn *websocket.Conn, messageID string, result p.WorkspacePrepared) {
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
	frame := read(conn)
	request, ok := frame.Message.(*p.PrepareWorkspace)
	if !ok || request.WorkspaceID != detail.Thread.ID || request.CommandID != detail.Workspace.CommandID {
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
	if saved.Workspace.State != "failed" || saved.Workspace.Failure == nil || len(saved.Posts) != 1 {
		t.Fatal("ack preceded saved result", saved)
	}
	endpoint := "/api/threads/" + detail.Thread.ID + "/workspace/retry"
	call(t, server, "POST", endpoint, `{}`, 400, nil)
	call(t, server, "POST", endpoint, `{"commandId":"unknown"}`, 409, nil)
	call(t, server, "POST", endpoint, `{"commandId":"`+request.CommandID+`","author":"forged"}`, 400, nil)
	var retried, duplicate project.Workspace
	call(t, server, "POST", endpoint, `{"commandId":"`+request.CommandID+`"}`, 200, &retried)
	call(t, server, "POST", endpoint, `{"commandId":"`+request.CommandID+`"}`, 200, &duplicate)
	if retried.CommandID == request.CommandID || retried.CommandID != duplicate.CommandID || retried.ID != detail.Thread.ID {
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
	if saved.Workspace.CommandID != next.CommandID || saved.Workspace.State != "preparing" {
		t.Fatal("late fact overwrote retry", saved.Workspace)
	}
	ready := p.WorkspacePrepared{CommandID: next.CommandID, NodeID: next.NodeID, ProjectID: next.ProjectID, WorkspaceID: next.WorkspaceID, Repository: next.Repository, State: "ready", Cwd: "/repo/.amadeus/worktrees/stable", BaseRevision: "0123456789012345678901234567890123456789"}
	writeResult(conn, "ready-result", ready)
	if ack := read(conn).Message.(*p.Ack); ack.MessageID != "ready-result" {
		t.Fatal(ack)
	}
	call(t, server, "GET", "/api/threads/"+detail.Thread.ID, "", 200, &saved)
	if saved.Workspace.State != "ready" || saved.Workspace.Cwd != ready.Cwd || saved.Workspace.BaseRevision != ready.BaseRevision || len(saved.Posts) != 1 || len(saved.Participants) != 1 || saved.Posts[0].Work == nil || saved.Posts[0].Work.State != "queued" {
		t.Fatal(saved)
	}
}
