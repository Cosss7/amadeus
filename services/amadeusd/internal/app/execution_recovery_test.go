package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"testing/fstest"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/app/project"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/localdb"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/runtime"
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
	db      *sql.DB
	link    *p.LocalLink
	done    chan struct{}
	err     error
	queries []*p.ReconcileRequest
}

func testExecutionAPI(t *testing.T) (*API, *httptest.Server, *sql.DB) {
	t.Helper()
	db, err := localdb.Open(filepath.Join(t.TempDir(), "amadeus.db"), project.InitSchema, runtime.InitSchema)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	api, err := NewLocal(t.Context(), db.DB)
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(api.Handler(fstest.MapFS{"index.html": {Data: []byte("test")}}))
	t.Cleanup(server.Close)
	return api, server, db.DB
}

func connectExecution(t *testing.T, ctx context.Context, api *API, db *sql.DB, registration p.Register) *recoveryWire {
	t.Helper()
	executor, scheduler := p.NewLocalLink()
	wire := &recoveryWire{t: t, ctx: ctx, db: db, link: executor, done: make(chan struct{})}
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
	frame, err := p.NewFrame(id, message)
	if err != nil {
		wire.t.Fatal(err)
	}
	if err := wire.link.Write(wire.ctx, frame); err != nil {
		wire.t.Fatal(err)
	}
}

func (wire *recoveryWire) persistDispatch(dispatch *p.Dispatch) {
	wire.t.Helper()
	fingerprint, err := p.Encode("command", dispatch)
	if err != nil {
		wire.t.Fatal(err)
	}
	body, err := json.Marshal(map[string]any{
		"kind": "dispatch", "stage": "admitted", "commandId": dispatch.CommandID,
		"execution": dispatch.Execution, "fingerprint": string(fingerprint),
		"receipt": p.Receipt{CommandID: dispatch.CommandID, Execution: dispatch.Execution, Admission: p.Admitted},
	})
	if err != nil {
		wire.t.Fatal(err)
	}
	if _, err := wire.db.ExecContext(wire.ctx, "insert into command(id,body) values(?,?)", dispatch.CommandID, string(body)); err != nil {
		wire.t.Fatal(err)
	}
}

func (wire *recoveryWire) persistResult(id string, result p.Result) {
	wire.t.Helper()
	body, err := json.Marshal(struct {
		Result p.Result `json:"result"`
	}{Result: result})
	if err != nil {
		wire.t.Fatal(err)
	}
	tx, err := wire.db.BeginTx(wire.ctx, nil)
	if err != nil {
		wire.t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(wire.ctx, `insert into command(id,body) values(?,?)
		on conflict(id) do update set body=json_patch(command.body, excluded.body)`, result.CommandID, string(body)); err != nil {
		wire.t.Fatal(err)
	}
	if _, err := tx.ExecContext(wire.ctx, "insert into outbox(id,result_command_id) values(?,?)", id, result.CommandID); err != nil {
		wire.t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		wire.t.Fatal(err)
	}
}

func (wire *recoveryWire) notifyResult(id, commandID string) {
	wire.t.Helper()
	wire.send(id, p.LocalResultReady{CommandID: commandID})
	ticker := time.NewTicker(time.Millisecond)
	defer ticker.Stop()
	for {
		var pending bool
		if err := wire.db.QueryRowContext(wire.ctx, "select exists(select 1 from outbox where id=?)", id).Scan(&pending); err != nil {
			wire.t.Fatal(err)
		}
		if !pending {
			return
		}
		select {
		case <-wire.ctx.Done():
			wire.t.Fatal(wire.ctx.Err())
		case <-wire.done:
			wire.t.Fatal("execution link closed before publishing result", wire.err)
		case <-ticker.C:
		}
	}
}

func (wire *recoveryWire) publishResult(id string, result p.Result) {
	wire.t.Helper()
	wire.persistResult(id, result)
	wire.notifyResult(id, result.CommandID)
}

func (wire *recoveryWire) read() p.Message {
	wire.t.Helper()
	return wire.readFrame().Message
}

func (wire *recoveryWire) readFrame() p.Frame {
	wire.t.Helper()
	frame, err := wire.link.Read(wire.ctx)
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
	api, _, db := testExecutionAPI(t)
	store, user := api.projects, api.local
	ctx, cancel := context.WithTimeout(project.WithUser(context.Background(), user), 12*time.Second)
	defer cancel()
	created, err := store.CreateProject(ctx, project.ProjectInput{Name: "A", NodeID: LocalNodeID, Path: "/repo"})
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
		return connectExecution(t, ctx, api, db, registration)
	}
	wire := connect()
	dispatch, ok := wire.read().(*p.Dispatch)
	if !ok {
		t.Fatal("missing initial dispatch")
	}
	wire.persistDispatch(dispatch)
	// A crash can occur after admission and before even its first receipt.
	wire.close()
	wire = connect()
	known := wire.query().Known
	if len(known) != 1 || known[0].Execution != dispatch.Execution || known[0].InstanceID != "" {
		t.Fatal("admitted command lost its original Run", known)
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
	// The Runtime commits before notifying the app. The next connection
	// can consume the original pending result and replay its notification.
	wire.persistResult("pending-result", result)
	wire.close()
	wire = connect()
	wire.notifyResult("pending-result", result.CommandID)
	wire.send("pending-result", p.LocalResultReady{CommandID: result.CommandID})
	wire.publishResult("same-fact-new-notification", result)
	run, err = store.Run(ctx, dispatch.Execution.RunID)
	if err != nil || run.Result == nil || run.Result.Output != "原结果" || run.State != "completed" || run.NodeHeld || run.ThreadHeld {
		t.Fatal(run, err)
	}
	detail, err := store.Thread(ctx, thread.Thread.ID)
	if err != nil || len(detail.Posts) != 2 || len(detail.Participants) != 1 || detail.Participants[0].SessionID != handle.SessionID || detail.Posts[1].Author.ID != dispatch.Execution.AgentID || detail.Posts[1].Body != result.Output || detail.Posts[0].Work.State != "completed" {
		t.Fatal("recovery republished output or replaced a participant", detail, err)
	}
}
