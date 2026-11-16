package main

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	p "github.com/Cosss7/tina/packages/protocol"
	"github.com/Cosss7/tina/services/control-plane/internal/project"
	"github.com/coder/websocket"
)

func TestExecutionConnectionDispatchesFrozenInputAndKeepsResultPending(t *testing.T) {
	store, server := testAPI(t)
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	token := strings.Repeat("t", 32)
	if err := store.EnrollNode(ctx, "node", "Local", token, true); err != nil {
		t.Fatal(err)
	}
	configuration, err := store.CreateAgent(ctx, project.AgentInput{Name: "helper", EngineID: "fake", Model: "test/slow"})
	if err != nil {
		t.Fatal(err)
	}
	configuredProject, err := store.CreateProject(ctx, project.ProjectInput{Name: "A", Repository: "/repo"})
	if err != nil {
		t.Fatal(err)
	}
	create := func(id string) project.ThreadDetail {
		t.Helper()
		detail, err := store.CreateThread(ctx, project.CreateThreadInput{ClientID: id, ProjectID: configuredProject.ID, Title: id, Body: "@helper 分析问题"})
		if err != nil {
			t.Fatal(err)
		}
		request := p.PrepareWorkspace{CommandID: detail.Workspace.CommandID, NodeID: "node", ProjectID: configuredProject.ID, WorkspaceID: detail.Thread.ID, Repository: "/repo"}
		if _, err := store.MarkWorkspaceDispatched(ctx, request); err != nil {
			t.Fatal(err)
		}
		ready := p.WorkspacePrepared{CommandID: request.CommandID, NodeID: "node", ProjectID: request.ProjectID, WorkspaceID: request.WorkspaceID, Repository: request.Repository, State: "ready", Cwd: "/repo/worktree/" + detail.Thread.ID, BaseRevision: "revision"}
		if err := store.AcceptWorkspaceResult(ctx, "node", "workspace-"+id, ready); err != nil {
			t.Fatal(err)
		}
		return detail
	}
	thread := create("first")
	if _, err := store.CreatePost(ctx, thread.Thread.ID, project.CreatePostInput{ClientID: "background", Body: "排队期间补充背景"}); err != nil {
		t.Fatal(err)
	}
	conn, _, err := websocket.Dial(ctx, strings.Replace(server.URL, "http", "ws", 1)+"/ws/tinad", &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": {"Bearer " + token}, "X-Tina-Node": {"node"}}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.CloseNow() })
	write := func(id string, message p.Message) {
		t.Helper()
		data, err := p.Encode(id, message)
		if err != nil {
			t.Fatal(err)
		}
		if err := conn.Write(ctx, websocket.MessageText, data); err != nil {
			t.Fatal(err)
		}
	}
	read := func() p.Message {
		t.Helper()
		for {
			_, data, err := conn.Read(ctx)
			if err != nil {
				t.Fatal(err)
			}
			frame, err := p.Decode(data)
			if err != nil {
				t.Fatal(err)
			}
			if _, query := frame.Message.(*p.ReconcileRequest); !query {
				return frame.Message
			}
		}
	}
	write("register", p.Register{NodeID: "node", Name: "Local", Version: "test", MaxConcurrent: 1, Projects: []p.ProjectAuthorization{{ID: configuredProject.ID, Repository: "/repo"}}, Engines: []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: p.Capabilities{Resume: true, Interrupt: p.InterruptTurn}}}})
	dispatch, ok := read().(*p.Dispatch)
	if !ok || dispatch.Execution.AgentID != thread.Participants[0].ID || dispatch.Execution.SessionID != thread.Participants[0].SessionID || dispatch.Config.Model != configuration.Model || dispatch.Workspace == nil || dispatch.Workspace.ID != thread.Thread.ID || !strings.Contains(dispatch.Input, "排队期间补充背景") {
		t.Fatal("incorrect dispatch", dispatch)
	}
	if _, err := store.CreatePost(ctx, thread.Thread.ID, project.CreatePostInput{ClientID: "next", Body: "@helper 第二项"}); err != nil {
		t.Fatal(err)
	}
	result := p.Result{Execution: dispatch.Execution, CommandID: dispatch.CommandID, InstanceID: "instance", Seq: 3, OccurredAt: time.Now().UTC(), State: p.Completed, Output: "分析结果", Handle: &p.SessionHandle{EngineID: "fake", SessionID: dispatch.Execution.SessionID, NativeID: "native"}}
	write("result", result)
	ack, ok := read().(*p.Ack)
	if !ok || ack.MessageID != "result" {
		t.Fatal("missing committed-result ack", ack)
	}
	saved, err := store.Run(ctx, dispatch.Execution.RunID)
	if err != nil || saved.Result == nil || saved.State != "awaiting_post" || !saved.ThreadHeld || !saved.NodeHeld {
		t.Fatal(saved, err)
	}
	write("same-result-new-envelope", result)
	if ack := read().(*p.Ack); ack.MessageID != "same-result-new-envelope" {
		t.Fatal(ack)
	}
	stop := p.Event{Execution: dispatch.Execution, CommandID: dispatch.CommandID, InstanceID: "instance", Seq: 4, OccurredAt: time.Now().UTC(), Kind: p.StopReported, Stop: &p.StopEvidence{Mode: p.InterruptProcess, ActivityStopped: true, Root: p.ExitNotApplicable, Workload: p.ExitNotApplicable}}
	write("stop", stop)
	if ack := read().(*p.Ack); ack.MessageID != "stop" {
		t.Fatal(ack)
	}
	var detail project.ThreadDetail
	call(t, server, "GET", "/api/threads/"+thread.Thread.ID, "", 200, &detail)
	if len(detail.Posts) != 3 || detail.Posts[0].Work.State != "awaiting_post" || detail.Posts[2].Work.State != "queued" || len(detail.Participants) != 2 {
		encoded, _ := json.Marshal(detail)
		t.Fatal("result published or queue advanced early", string(encoded))
	}
	other := create("other")
	next, ok := read().(*p.Dispatch)
	if !ok || next.Workspace.ID != other.Thread.ID {
		t.Fatal("released node capacity was not available to another Thread", next)
	}
	saved, err = store.Run(ctx, dispatch.Execution.RunID)
	if err != nil || saved.NodeHeld || !saved.ThreadHeld || saved.Dispatch.Input != dispatch.Input {
		t.Fatal("result or frozen background changed", saved, err)
	}
}
