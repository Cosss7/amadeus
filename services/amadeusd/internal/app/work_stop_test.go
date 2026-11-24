package app

import (
	"context"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/app/project"
)

func TestStopReceiptNeedsProofAndSurvivesLostAckWithoutInventingResult(t *testing.T) {
	api, server, db := testExecutionAPI(t)
	store, user := api.projects, api.local
	ctx, cancel := context.WithTimeout(project.WithUser(context.Background(), user), 12*time.Second)
	defer cancel()
	helper, err := store.CreateAgent(ctx, project.AgentInput{Name: "helper", EngineID: "fake", NodeID: LocalNodeID})
	if err != nil {
		t.Fatal(err)
	}
	configured, err := store.CreateProject(ctx, project.ProjectInput{Name: "A", NodeID: LocalNodeID, Path: "/repo"})
	if err != nil {
		t.Fatal(err)
	}
	thread, err := store.CreateThread(ctx, project.CreateThreadInput{ClientID: "stop", Title: "停止当前项", ProjectID: configured.ID, Body: "等待原工作", Mention: registeredAgentTarget(helper.ID)})
	if err != nil {
		t.Fatal(err)
	}
	prepareThreadFixture(t, ctx, store, thread, "/repo/worktree")
	registration := p.Register{NodeID: LocalNodeID, Name: "Local", Version: "test", MaxConcurrent: 1, Engines: []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: p.Capabilities{Resume: true, Interrupt: p.InterruptTurn}}}}
	connect := func() *recoveryWire {
		return connectExecution(t, ctx, api, db, registration)
	}
	wire := connect()
	dispatch, ok := wire.read().(*p.Dispatch)
	if !ok {
		t.Fatal("missing first dispatch")
	}
	wire.persistDispatch(dispatch)
	handle := &p.SessionHandle{EngineID: "fake", SessionID: dispatch.Execution.SessionID, NativeID: "native"}
	wire.send("opened", p.Event{Execution: dispatch.Execution, CommandID: dispatch.CommandID, InstanceID: "instance", Seq: 1, OccurredAt: time.Now().UTC(), Kind: p.SessionOpened, Handle: handle})
	wire.ack("opened")
	queued, err := store.CreatePost(ctx, thread.Thread.ID, project.CreatePostInput{ClientID: "queued", Body: "后面的工作", Mention: registeredAgentTarget(helper.ID)})
	if err != nil {
		t.Fatal(err)
	}
	endpoint := "/api/threads/" + thread.Thread.ID + "/works/" + thread.Posts[0].Work.ID + "/stop"
	call(t, server, "POST", endpoint, `null`, 400, nil)
	var stopped, repeated project.Work
	call(t, server, "POST", endpoint, `{}`, 200, &stopped)
	call(t, server, "POST", endpoint, `{}`, 200, &repeated)
	if stopped.State != "stopping" || stopped.StopID == "" || repeated.StopID != stopped.StopID {
		t.Fatal(stopped, repeated)
	}
	var command *p.Cancel
	for command == nil {
		switch message := wire.read().(type) {
		case *p.Cancel:
			command = message
		case *p.ReconcileRequest:
		default:
			t.Fatalf("unexpected message before stop dispatch: %T", message)
		}
	}
	if command.CommandID != stopped.StopID || command.Execution != dispatch.Execution || command.InstanceID != "instance" {
		t.Fatal(command)
	}
	ack := func(id string) {
		t.Helper()
		for {
			switch message := wire.read().(type) {
			case *p.Ack:
				if message.MessageID != id {
					t.Fatal(message)
				}
				return
			case *p.Cancel:
				if message.CommandID != command.CommandID {
					t.Fatal("stop changed target", message)
				}
			case *p.ReconcileRequest:
			default:
				t.Fatalf("unexpected message while awaiting stop ack: %T", message)
			}
		}
	}
	receipt := p.Receipt{CommandID: command.CommandID, Execution: command.Execution, InstanceID: command.InstanceID, Admission: p.Accepted}
	wire.send("cancel-accepted", receipt)
	ack("cancel-accepted")
	run, err := store.Run(ctx, dispatch.Execution.RunID)
	if err != nil || !run.NodeHeld || !run.ThreadHeld || run.InputAccepted || run.Result != nil {
		t.Fatal("acceptance was mistaken for stop or original input evidence", run, err)
	}
	current, err := store.Thread(ctx, thread.Thread.ID)
	if err != nil || current.Posts[1].Work.State != "queued" {
		t.Fatal(current, err)
	}
	// Remove the waiting item to isolate lost-ack recovery from new dispatches.
	call(t, server, "POST", "/api/threads/"+thread.Thread.ID+"/works/"+queued.Work.ID+"/cancel", `{}`, 200, nil)
	receipt.Stop = &p.StopEvidence{Mode: p.InterruptProcess, ActivityStopped: true, Root: p.ExitNotApplicable, Workload: p.ExitNotApplicable}
	wire.send("stop-proof-lost-ack", receipt)
	for {
		run, err = store.Run(ctx, dispatch.Execution.RunID)
		if err != nil {
			t.Fatal(err)
		}
		if !run.NodeHeld && !run.ThreadHeld {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(time.Millisecond):
		}
	}
	if run.Result != nil {
		t.Fatal("independent stop proof invented an engine result", run.Result)
	}
	wire.close()
	wire = connect()
	wire.send("stop-proof-lost-ack", receipt)
	ack("stop-proof-lost-ack")
	current, err = store.Thread(ctx, thread.Thread.ID)
	if err != nil || current.Posts[0].Work.State != "cancelled" || current.Posts[0].Work.CanStop {
		t.Fatal(current, err)
	}
	continued, err := store.CreatePost(ctx, thread.Thread.ID, project.CreatePostInput{ClientID: "later", Body: "新工作", Mention: registeredAgentTarget(helper.ID)})
	if err != nil {
		t.Fatal(err)
	}
	var next *p.Dispatch
	for next == nil {
		switch message := wire.read().(type) {
		case *p.Dispatch:
			next = message
		case *p.ReconcileRequest:
		default:
			t.Fatalf("unexpected message after confirmed stop: %T", message)
		}
	}
	if next.Execution.AgentID != continued.Work.ParticipantID {
		t.Fatal("wrong queued item advanced", next)
	}
	// A real completed result can arrive after the independent stop receipt.
	late := p.Result{Execution: dispatch.Execution, CommandID: dispatch.CommandID, InstanceID: "instance", Seq: 2, OccurredAt: time.Now().UTC(), State: p.Completed, Output: "原活动的完整结果", Handle: handle}
	wire.publishResult("late-native-result", late)
	current, err = store.Thread(ctx, thread.Thread.ID)
	if err != nil || len(current.Posts) != 4 || current.Posts[0].Work.State != "completed" || current.Posts[3].Body != late.Output || current.Posts[2].Work.State != "dispatching" {
		t.Fatal("late original result changed later work or was lost", current, err)
	}
}
