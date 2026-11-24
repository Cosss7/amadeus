package collaboration

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"testing/fstest"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/collaboration/project"
)

func TestSlowReconciliationKeepsOutstandingRequestsUntilAnswered(t *testing.T) {
	peer := &executionPeer{registration: p.Register{NodeID: LocalNodeID}, reconciliations: map[string]uint64{}, reconcileNext: 8}
	for index := uint64(1); index <= 8; index++ {
		peer.reconciliations[fmt.Sprintf("request-%d", index)] = index
	}
	run := project.Run{Sent: true, NodeHeld: true, NeedsReconcile: true, Dispatch: p.Dispatch{Execution: p.Execution{NodeID: LocalNodeID}}}
	// The node has not answered any of these requests yet. No ninth request
	// should be sent, and its oldest pending response must remain usable.
	if err := (&API{}).reconcileRuns(context.Background(), peer, []project.Run{run}); err != nil {
		t.Fatal(err)
	}
	if len(peer.reconciliations) != 8 || peer.reconciliations["request-1"] != 1 || peer.reconcileNext != 8 {
		t.Fatal("slow node lost all valid reconciliation identities", peer.reconciliations)
	}
}

type recoveryWire struct {
	t       *testing.T
	ctx     context.Context
	link    *p.LocalLink
	done    chan struct{}
	err     error
	queries []*p.ReconcileRequest
}

func testExecutionAPI(t *testing.T) (*API, *httptest.Server) {
	t.Helper()
	api, err := OpenLocal(t.Context(), filepath.Join(t.TempDir(), "projects.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { api.Close() })
	server := httptest.NewServer(api.Handler(fstest.MapFS{"index.html": {Data: []byte("test")}}))
	t.Cleanup(server.Close)
	return api, server
}

func connectExecution(t *testing.T, ctx context.Context, api *API, registration p.Register) *recoveryWire {
	t.Helper()
	executor, scheduler := p.NewLocalLink()
	wire := &recoveryWire{t: t, ctx: ctx, link: executor, done: make(chan struct{})}
	go func() {
		defer close(wire.done)
		defer scheduler.Close()
		wire.err = api.RunLocal(ctx, ctx, LocalNodeID, scheduler)
	}()
	t.Cleanup(wire.close)
	wire.send("register", registration)
	return wire
}

func (wire *recoveryWire) close() {
	wire.link.Close()
	<-wire.done
}

func (wire *recoveryWire) expectRejection() {
	wire.t.Helper()
	for {
		if _, err := wire.link.Read(wire.ctx); err != nil {
			if !errors.Is(err, io.EOF) {
				wire.t.Fatal("execution link did not reject the frame", err)
			}
			break
		}
	}
	<-wire.done
	var rejection executionPolicyError
	if !errors.As(wire.err, &rejection) {
		wire.t.Fatal("execution link did not report a policy violation", wire.err)
	}
}

func (wire *recoveryWire) send(id string, message p.Message) {
	wire.t.Helper()
	data, err := p.Encode(id, message)
	if err != nil {
		wire.t.Fatal(err)
	}
	if err := wire.link.Write(wire.ctx, data); err != nil {
		wire.t.Fatal(err)
	}
}

func (wire *recoveryWire) read() p.Message {
	wire.t.Helper()
	return wire.readFrame().Message
}

func (wire *recoveryWire) readFrame() p.Frame {
	wire.t.Helper()
	data, err := wire.link.Read(wire.ctx)
	if err != nil {
		wire.t.Fatal(err)
	}
	frame, err := p.Decode(data)
	if err != nil {
		wire.t.Fatal(err)
	}
	return frame
}

func (wire *recoveryWire) ack(id string) {
	wire.t.Helper()
	for {
		switch message := wire.read().(type) {
		case *p.Ack:
			if message.MessageID != id {
				wire.t.Fatalf("ack=%s, want %s", message.MessageID, id)
			}
			return
		case *p.ReconcileRequest:
			wire.queries = append(wire.queries, message)
		default:
			wire.t.Fatalf("unexpected command while awaiting ack: %T", message)
		}
	}
}

func (wire *recoveryWire) query() *p.ReconcileRequest {
	wire.t.Helper()
	if len(wire.queries) > 0 {
		query := wire.queries[0]
		wire.queries = wire.queries[1:]
		return query
	}
	message := wire.read()
	query, ok := message.(*p.ReconcileRequest)
	if !ok {
		wire.t.Fatalf("sent input was dispatched again instead of queried: %T", message)
	}
	return query
}

func TestConnectionRecoveryRejectsStaleSnapshotsAndReplaysCommittedResults(t *testing.T) {
	api, _ := testExecutionAPI(t)
	store, user := api.projects, api.local
	ctx, cancel := context.WithTimeout(project.WithUser(context.Background(), user), 12*time.Second)
	defer cancel()
	created, err := store.CreateProject(ctx, project.ProjectInput{Name: "A"})
	if err != nil {
		t.Fatal(err)
	}
	helper, err := store.CreateAgent(ctx, project.AgentInput{Name: "helper", EngineID: "fake", NodeID: LocalNodeID})
	if err != nil {
		t.Fatal(err)
	}
	thread, err := store.CreateThread(ctx, project.CreateThreadInput{ClientID: "create", ProjectID: created.ID, Title: "断线恢复", Body: "执行一次", Mention: registeredAgentTarget(helper.ID)})
	if err != nil {
		t.Fatal(err)
	}
	prepareThreadFixture(t, ctx, store, thread, "/repo/.amadeus/worktree")
	registration := p.Register{NodeID: LocalNodeID, Name: "Local", Version: "test", MaxConcurrent: 1, Engines: []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: p.Capabilities{Resume: true, Interrupt: p.InterruptTurn}}}}
	connect := func() *recoveryWire {
		return connectExecution(t, ctx, api, registration)
	}
	wire := connect()
	dispatch, ok := wire.read().(*p.Dispatch)
	if !ok {
		t.Fatal("missing initial dispatch")
	}
	handle := &p.SessionHandle{EngineID: "fake", SessionID: dispatch.Execution.SessionID, NativeID: "original-native"}
	wire.send("accepted", p.Receipt{Execution: dispatch.Execution, CommandID: dispatch.CommandID, InstanceID: "instance", Admission: p.Accepted, Handle: handle})
	wire.ack("accepted")
	started := p.Event{Execution: dispatch.Execution, CommandID: dispatch.CommandID, InstanceID: "instance", Seq: 1, OccurredAt: time.Now().UTC(), Kind: p.ActivityStarted}
	wire.send("started", started)
	wire.ack("started")
	wire.send("acceptance-unknown", p.Receipt{Execution: dispatch.Execution, CommandID: dispatch.CommandID, InstanceID: "instance", Admission: p.Unknown, Failure: &p.Failure{Code: "native_acceptance_unknown", Message: "acceptance reply was lost"}})
	wire.ack("acceptance-unknown")
	oldQuery := wire.query()
	wire.close()
	wire = connect()
	observation := p.Observation{Cursor: p.Cursor{Execution: dispatch.Execution, InstanceID: "instance", LastSeq: 1}, State: "running", Handle: handle}
	response := func(requestID string, value p.Observation) p.ReconcileResponse {
		return p.ReconcileResponse{NodeID: LocalNodeID, RequestID: requestID, Observations: []p.Observation{value}}
	}
	wire.send("old-connection", response(oldQuery.RequestID, observation))
	wire.ack("old-connection")
	assertUnknown := func() {
		t.Helper()
		run, err := store.Run(ctx, dispatch.Execution.RunID)
		if err != nil || run.State != "unknown" || !run.NeedsReconcile || !run.NodeHeld || !run.ThreadHeld {
			t.Fatal("old snapshot cleared unresolved execution", run, err)
		}
	}
	assertUnknown()
	firstQuery, laterQuery := wire.query(), wire.query()
	unknown := observation
	unknown.State = "unknown"
	wire.send("current-unknown", response(laterQuery.RequestID, unknown))
	wire.ack("current-unknown")
	wire.send("earlier-round", response(firstQuery.RequestID, observation))
	wire.ack("earlier-round")
	assertUnknown()
	current := wire.query()
	wire.send("current-running", response(current.RequestID, observation))
	wire.ack("current-running")
	run, err := store.Run(ctx, dispatch.Execution.RunID)
	if err != nil || run.State != "running" || run.NeedsReconcile {
		t.Fatal("fresh running evidence did not restore the existing run", run, err)
	}
	result := p.Result{Execution: dispatch.Execution, CommandID: dispatch.CommandID, InstanceID: "instance", Seq: 2, OccurredAt: time.Now().UTC(), State: p.Completed, Output: "原结果", Handle: handle, Stop: &p.StopEvidence{Mode: p.InterruptProcess, ActivityStopped: true, Root: p.ExitNotApplicable, Workload: p.ExitNotApplicable}}
	wire.send("lost-ack", result)
	// Deliberately do not read the result ack. Prove it committed, disconnect,
	// then resend the original outbox fact on the next authenticated connection.
	for {
		run, err = store.Run(ctx, dispatch.Execution.RunID)
		if err != nil {
			t.Fatal(err)
		}
		if run.Result != nil {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(time.Millisecond):
		}
	}
	wire.close()
	wire = connect()
	wire.send("lost-ack", result)
	wire.ack("lost-ack")
	wire.send("same-fact-new-envelope", result)
	wire.ack("same-fact-new-envelope")
	run, err = store.Run(ctx, dispatch.Execution.RunID)
	if err != nil || run.Result.Output != "原结果" || run.State != "completed" || run.NodeHeld || run.ThreadHeld {
		t.Fatal(run, err)
	}
	detail, err := store.Thread(ctx, thread.Thread.ID)
	if err != nil || len(detail.Posts) != 2 || len(detail.Participants) != 1 || detail.Participants[0].SessionID != handle.SessionID || detail.Posts[1].Author.ID != dispatch.Execution.AgentID || detail.Posts[1].Body != result.Output || detail.Posts[0].Work.State != "completed" {
		t.Fatal("recovery republished output or replaced a participant", detail, err)
	}
}
