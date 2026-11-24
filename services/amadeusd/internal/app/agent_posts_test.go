package app

import (
	"context"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/app/project"
)

func TestAgentPostDecisionSurvivesLostResponseAndActivityEnd(t *testing.T) {
	api, _, db := testExecutionAPI(t)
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
	thread, err := store.CreateThread(ctx, project.CreateThreadInput{ClientID: "create", ProjectID: configured.ID, Title: "工作中发帖", Body: "执行", Mention: registeredAgentTarget(helper.ID)})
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
		t.Fatal("missing execution dispatch")
	}
	wire.persistDispatch(dispatch)
	handle := &p.SessionHandle{EngineID: "fake", SessionID: dispatch.Execution.SessionID, NativeID: "native"}
	wire.publishFact("accepted", p.Receipt{Execution: dispatch.Execution, CommandID: dispatch.CommandID, InstanceID: "instance", Admission: p.Accepted, Handle: handle})
	postRequest := p.AgentPostRequest{RequestID: "progress-1", CommandID: dispatch.CommandID, Execution: dispatch.Execution, InstanceID: "instance", Body: "已开始处理。"}
	wire.persistFact("request-first", postRequest)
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
	if !wire.pending("request-first") {
		t.Fatal("application commit consumed the unpublished Agent post decision")
	}
	wire.close()
	wire = connect()
	decision := func() p.AgentPostResult {
		t.Helper()
		for {
			switch message := wire.read().(type) {
			case *p.AgentPostResult:
				return *message
			case *p.ReconcileRequest:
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
	if !wire.pending("request-first") {
		t.Fatal("returning the decision cleared the Agent post before Runtime stored it")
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
	if _, err := store.CreateAgent(ctx, project.AgentInput{Name: "missing", EngineID: "fake", NodeID: LocalNodeID}); err != nil {
		t.Fatal(err)
	}
	wire.send("replayed-rejection", bad)
	if replay := decision(); replay.Failure == nil || replay.Failure.Message != rejected.Failure.Message || replay.PostID != "" {
		t.Fatal("rejected operation was reevaluated", replay)
	}
	bad.RequestID = "new-request-after-registration"
	wire.send("after-registering-target", bad)
	if frozen := decision(); frozen.Failure == nil || frozen.PostID != "" {
		t.Fatal("original run accepted a newly registered target", frozen)
	}
	result := p.Result{Execution: dispatch.Execution, CommandID: dispatch.CommandID, InstanceID: "instance", Seq: 2, OccurredAt: time.Now().UTC(), State: p.Completed, Output: "最终回复。", Handle: handle, Stop: &p.StopEvidence{Mode: p.InterruptProcess, ActivityStopped: true, Root: p.ExitNotApplicable, Workload: p.ExitNotApplicable}}
	wire.publishResult("terminal", result)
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
	wire.expectRejection()
}
