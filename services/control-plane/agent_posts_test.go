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

func TestAgentPostDecisionSurvivesLostResponseAndActivityEnd(t *testing.T) {
	store, server, user := testAPI(t)
	ctx, cancel := context.WithTimeout(project.WithUser(context.Background(), user), 12*time.Second)
	defer cancel()
	token := strings.Repeat("p", 32)
	if err := store.EnrollNode(ctx, "node", "Local", token, true); err != nil {
		t.Fatal(err)
	}
	if _, err := store.CreateAgent(ctx, project.AgentInput{Name: "helper", EngineID: "fake"}); err != nil {
		t.Fatal(err)
	}
	configured, err := store.CreateProject(ctx, project.ProjectInput{Name: "A", Repository: "/repo", NodeID: "node"})
	if err != nil {
		t.Fatal(err)
	}
	thread, err := store.CreateThread(ctx, project.CreateThreadInput{ClientID: "create", ProjectID: configured.ID, Title: "工作中发帖", Body: "@helper 执行"})
	if err != nil {
		t.Fatal(err)
	}
	request := p.PrepareWorkspace{CommandID: thread.Workspace.CommandID, NodeID: "node", ProjectID: configured.ID, WorkspaceID: thread.Thread.ID, Repository: "/repo"}
	if _, err := store.MarkWorkspaceDispatched(ctx, request); err != nil {
		t.Fatal(err)
	}
	if err := store.AcceptWorkspaceResult(ctx, "node", "prepared", p.WorkspacePrepared{CommandID: request.CommandID, NodeID: "node", ProjectID: request.ProjectID, WorkspaceID: request.WorkspaceID, Repository: request.Repository, State: "ready", Cwd: "/repo/worktree", BaseRevision: "revision"}); err != nil {
		t.Fatal(err)
	}
	registration := p.Register{NodeID: "node", Name: "Local", Version: "test", MaxConcurrent: 1, Projects: []p.ProjectAuthorization{{ID: configured.ID, Repository: "/repo"}}, Engines: []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: p.Capabilities{Resume: true, Interrupt: p.InterruptTurn}}}}
	connect := func() *recoveryWire {
		t.Helper()
		conn, _, err := websocket.Dial(ctx, strings.Replace(server.URL, "http", "ws", 1)+"/ws/amadeusd", &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": {"Bearer " + token}, "X-Amadeus-Node": {"node"}}})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { conn.CloseNow() })
		wire := &recoveryWire{t: t, ctx: ctx, conn: conn}
		wire.send("register", registration)
		return wire
	}
	wire := connect()
	dispatch, ok := wire.read().(*p.Dispatch)
	if !ok {
		t.Fatal("missing execution dispatch")
	}
	handle := &p.SessionHandle{EngineID: "fake", SessionID: dispatch.Execution.SessionID, NativeID: "native"}
	wire.send("accepted", p.Receipt{Execution: dispatch.Execution, CommandID: dispatch.CommandID, InstanceID: "instance", Admission: p.Accepted, Handle: handle})
	wire.ack("accepted")
	postRequest := p.AgentPostRequest{RequestID: "progress-1", CommandID: dispatch.CommandID, Execution: dispatch.Execution, InstanceID: "instance", Body: "已开始处理。"}
	wire.send("request-first", postRequest)
	// Prove commit without consuming the response, then reconnect and replay.
	for {
		detail, err := store.Thread(ctx, thread.Thread.ID)
		if err != nil {
			t.Fatal(err)
		}
		if len(detail.Posts) == 2 {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(time.Millisecond):
		}
	}
	wire.conn.CloseNow()
	wire = connect()
	decision := func() p.AgentPostResult {
		t.Helper()
		for {
			switch message := wire.read().(type) {
			case *p.AgentPostResult:
				return *message
			case *p.ReconcileRequest:
				wire.queries = append(wire.queries, message)
			default:
				t.Fatalf("unexpected message while waiting for post decision: %T", message)
			}
		}
	}
	wire.send("request-first", postRequest)
	first := decision()
	if first.Failure != nil || first.PostID == "" || first.Execution != dispatch.Execution || first.InstanceID != "instance" || first.CommandID != dispatch.CommandID {
		t.Fatal(first)
	}
	wire.send("repacked-request", postRequest)
	if replay := decision(); replay.PostID != first.PostID || replay.Failure != nil {
		t.Fatal("lost response duplicated a publication", replay)
	}
	bad := postRequest
	bad.RequestID, bad.Body = "rejected-1", "@missing 尚不存在"
	wire.send("bad-request", bad)
	rejected := decision()
	if rejected.Failure == nil || rejected.PostID != "" {
		t.Fatal(rejected)
	}
	if _, err := store.CreateAgent(ctx, project.AgentInput{Name: "missing", EngineID: "fake"}); err != nil {
		t.Fatal(err)
	}
	wire.send("replayed-rejection", bad)
	if replay := decision(); replay.Failure == nil || replay.Failure.Message != rejected.Failure.Message || replay.PostID != "" {
		t.Fatal("rejected operation was reevaluated", replay)
	}
	result := p.Result{Execution: dispatch.Execution, CommandID: dispatch.CommandID, InstanceID: "instance", Seq: 2, OccurredAt: time.Now().UTC(), State: p.Completed, Output: "最终回复。", Handle: handle, Stop: &p.StopEvidence{Mode: p.InterruptProcess, ActivityStopped: true, Root: p.ExitNotApplicable, Workload: p.ExitNotApplicable}}
	wire.send("terminal", result)
	wire.ack("terminal")
	late := postRequest
	late.RequestID, late.Body = "offline-progress", "离线时已经提交的进展。"
	wire.send("late-original-activity", late)
	if response := decision(); response.PostID == "" || response.Failure != nil {
		t.Fatal("original activity's durable request was lost after terminal", response)
	}
	wire.send("replay-after-terminal", postRequest)
	if replay := decision(); replay.PostID != first.PostID {
		t.Fatal(replay)
	}
	detail, err := store.Thread(ctx, thread.Thread.ID)
	if err != nil || len(detail.Posts) != 4 || len(detail.Participants) != 1 || detail.Posts[0].Work.State != "completed" {
		t.Fatal("post decisions changed execution settlement or duplicated work", detail, err)
	}
	for _, post := range detail.Posts[1:] {
		if post.Author.ID != dispatch.Execution.AgentID || post.Author.Kind != "agent" {
			t.Fatal("wrong active author", post)
		}
	}
	postRequest.Body = "改变同一操作正文"
	wire.send("conflicting-operation", postRequest)
	for {
		_, _, err := wire.conn.Read(ctx)
		if err != nil {
			if websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
				t.Fatal("conflicting operation did not close with a policy violation", err)
			}
			break
		}
	}
}
