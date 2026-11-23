package main

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/control-plane/internal/project"
	"github.com/coder/websocket"
)

func TestExecutionConnectionPublishesOnceAndAdvancesFIFOAfterStop(t *testing.T) {
	store, server, user := testAPI(t)
	ctx, cancel := context.WithTimeout(project.WithUser(context.Background(), user), 8*time.Second)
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
	conn, _, err := websocket.Dial(ctx, strings.Replace(server.URL, "http", "ws", 1)+"/ws/amadeusd", &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": {"Bearer " + token}, "X-Amadeus-Node": {"node"}}})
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
	if _, err := store.CreatePost(ctx, thread.Thread.ID, project.CreatePostInput{ClientID: "next", Body: "@" + thread.Participants[0].Name + " 第二项"}); err != nil {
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
	var detail project.ThreadDetail
	call(t, server, "GET", "/api/threads/"+thread.Thread.ID, "", 200, &detail)
	if len(detail.Posts) != 4 || detail.Posts[0].Work.State != "awaiting_post" || detail.Posts[2].Work.State != "queued" || detail.Posts[3].Author.ID != dispatch.Execution.AgentID || detail.Posts[3].Body != result.Output {
		encoded, _ := json.Marshal(detail)
		t.Fatal("publication did not preserve the result author or wait for stop", string(encoded))
	}
	write("same-result-new-envelope", result)
	if ack := read().(*p.Ack); ack.MessageID != "same-result-new-envelope" {
		t.Fatal(ack)
	}
	stop := p.Event{Execution: dispatch.Execution, CommandID: dispatch.CommandID, InstanceID: "instance", Seq: 4, OccurredAt: time.Now().UTC(), Kind: p.StopReported, Stop: &p.StopEvidence{Mode: p.InterruptProcess, ActivityStopped: true, Root: p.ExitNotApplicable, Workload: p.ExitNotApplicable}}
	write("stop", stop)
	var next *p.Dispatch
	for {
		message := read()
		if command, ok := message.(*p.Dispatch); ok {
			next = command
			continue
		}
		if ack, ok := message.(*p.Ack); !ok || ack.MessageID != "stop" {
			t.Fatal("missing committed stop acknowledgement", message)
		}
		break
	}
	if next == nil {
		next, ok = read().(*p.Dispatch)
	}
	if next == nil || next.Workspace.ID != thread.Thread.ID || next.Execution.AgentID != dispatch.Execution.AgentID || next.Resume == nil || next.Resume.NativeID != result.Handle.NativeID {
		t.Fatal("confirmed stop did not release the next FIFO work", next)
	}
	saved, err = store.Run(ctx, dispatch.Execution.RunID)
	if err != nil || saved.State != "completed" || saved.NodeHeld || saved.ThreadHeld || saved.Dispatch.Input != dispatch.Input {
		t.Fatal("result or frozen background changed", saved, err)
	}
	// The same text from a different Work is a distinct publication.
	secondResult := p.Result{Execution: next.Execution, CommandID: next.CommandID, InstanceID: "instance-next", Seq: 1, OccurredAt: time.Now().UTC(), State: p.Completed, Output: result.Output, Stop: stop.Stop}
	write("next-result", secondResult)
	if ack, ok := read().(*p.Ack); !ok || ack.MessageID != "next-result" {
		t.Fatal("missing second result acknowledgement", ack)
	}
	write("late-original-result", result)
	if ack, ok := read().(*p.Ack); !ok || ack.MessageID != "late-original-result" {
		t.Fatal("missing replay acknowledgement", ack)
	}
	call(t, server, "GET", "/api/threads/"+thread.Thread.ID, "", 200, &detail)
	if len(detail.Posts) != 5 || len(detail.Participants) != 1 || detail.Posts[0].Work.State != "completed" || detail.Posts[2].Work.State != "completed" || detail.Posts[3].Body != detail.Posts[4].Body || detail.Posts[3].ID == detail.Posts[4].ID || detail.Posts[4].Author.ID != next.Execution.AgentID {
		encoded, _ := json.Marshal(detail)
		t.Fatal("result replay or equal text changed publication identity", string(encoded))
	}
}
