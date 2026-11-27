package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"testing/fstest"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/app/project"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/executor"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/localdb"
)

type recoveryWire struct {
	t    *testing.T
	ctx  context.Context
	db   *sql.DB
	link *p.LocalLink
	done chan struct{}
	err  error
}

type executionFixture struct {
	projects  *project.Service
	scheduler *ExecutionScheduler
	events    *EventStream
	server    *httptest.Server
	db        *sql.DB
}

func testExecutionAPI(t *testing.T) executionFixture {
	t.Helper()
	db, err := localdb.Open(filepath.Join(t.TempDir(), "amadeus.db"), project.InitSchema, executor.InitSchema)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	registry := testEngineRegistry(t)
	events := NewEventStream()
	projects := project.New(db.DB, registry, events.Publish)
	scheduler := NewExecutionScheduler(projects, events.Publish)
	static := fstest.MapFS{"index.html": {Data: []byte("test")}}
	server := httptest.NewServer(NewHandler(static, projects, registry, events, scheduler.Status))
	t.Cleanup(server.Close)
	configureTestRouter(t, server)
	return executionFixture{projects: projects, scheduler: scheduler, events: events, server: server, db: db.DB}
}

func (f executionFixture) connect(t *testing.T, ctx context.Context, maxConcurrent int, engines []p.EngineRegistration, observers ...observeRuns) *recoveryWire {
	t.Helper()
	executor, link := p.NewLocalLink()
	wire := &recoveryWire{t: t, ctx: ctx, db: f.db, link: executor, done: make(chan struct{})}
	observe := func(context.Context, []string) ([]p.Observation, error) { return nil, nil }
	if len(observers) != 0 {
		observe = observers[0]
	}
	go func() {
		defer close(wire.done)
		defer link.Close()
		wire.err = f.scheduler.Run(ctx, ctx, link, observe, maxConcurrent, engines)
	}()
	t.Cleanup(wire.close)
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

func (wire *recoveryWire) persistFact(id string, message p.Message) {
	wire.t.Helper()
	frame, err := p.Encode(id, message)
	if err != nil {
		wire.t.Fatal(err)
	}
	if _, err := wire.db.ExecContext(wire.ctx, "insert into outbox(id,frame) values(?,?)", id, frame); err != nil {
		wire.t.Fatal(err)
	}
}

func (wire *recoveryWire) publishFact(id string, message p.Message) {
	wire.t.Helper()
	wire.persistFact(id, message)
	wire.send(id, message)
	wire.awaitConsumed(id)
}

func (wire *recoveryWire) pending(id string) bool {
	wire.t.Helper()
	var pending bool
	if err := wire.db.QueryRowContext(wire.ctx, "select exists(select 1 from outbox where id=?)", id).Scan(&pending); err != nil {
		wire.t.Fatal(err)
	}
	return pending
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
	wire.awaitConsumed(id)
}

func (wire *recoveryWire) awaitConsumed(id string) {
	wire.t.Helper()
	ticker := time.NewTicker(time.Millisecond)
	defer ticker.Stop()
	for wire.pending(id) {
		select {
		case <-wire.ctx.Done():
			wire.t.Fatal(wire.ctx.Err())
		case <-wire.done:
			wire.t.Fatal("execution link closed before consuming", id, wire.err)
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

func (wire *recoveryWire) readNewWorkerDispatch(store *project.Service) *p.Dispatch {
	wire.t.Helper()
	preparation, ok := wire.read().(*p.Dispatch)
	if !ok || preparation.Config.Role != "router" {
		wire.t.Fatal("missing Worker preparation dispatch", preparation)
	}
	// Model a Router that chooses to let the Worker start with the trigger Post alone.
	wire.persistDispatch(preparation)
	instance := "preparation-" + preparation.Execution.RunID
	if _, err := store.HandleThreadTool(wire.ctx, p.ThreadToolRequest{
		Execution: preparation.Execution, CommandID: preparation.CommandID, InstanceID: instance,
		Action: "prepare_worker_context", OperationID: "empty-selection", Params: json.RawMessage(`{}`),
	}); err != nil {
		wire.t.Fatal(err)
	}
	handle := preparation.Resume
	if handle == nil {
		handle = &p.SessionHandle{EngineID: preparation.Config.EngineID, SessionID: preparation.Execution.SessionID, NativeID: "router-native"}
	}
	wire.publishResult("prepared-"+preparation.CommandID, p.Result{
		Execution: preparation.Execution, CommandID: preparation.CommandID, InstanceID: instance,
		Seq: 1, OccurredAt: time.Now().UTC(), State: p.Completed, Handle: handle,
		Stop: &p.StopEvidence{Mode: p.InterruptProcess, ActivityStopped: true, Root: p.ExitNotApplicable, Workload: p.ExitNotApplicable},
	})
	dispatch, ok := wire.read().(*p.Dispatch)
	if !ok || dispatch.Config.Role == "router" {
		wire.t.Fatal("missing Worker dispatch after preparation", dispatch)
	}
	return dispatch
}

func (wire *recoveryWire) readFrame() p.Frame {
	wire.t.Helper()
	frame, err := wire.link.Read(wire.ctx)
	if err != nil {
		wire.t.Fatal(err)
	}
	return frame
}

func TestConnectionRecoveryAppliesOnlyCurrentObservationsAndReplaysCommittedResults(t *testing.T) {
	fixture := testExecutionAPI(t)
	store := fixture.projects
	ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
	defer cancel()
	created, err := store.CreateProject(ctx, project.ProjectInput{Name: "A", Path: "/repo"})
	if err != nil {
		t.Fatal(err)
	}
	helper, err := store.CreateAgent(ctx, project.AgentInput{Name: "helper", EngineID: "fake"})
	if err != nil {
		t.Fatal(err)
	}
	thread, err := store.CreateThread(ctx, project.CreateThreadInput{ClientID: "create", ProjectID: created.ID, Title: "断线恢复", Body: "执行一次", Mention: registeredAgentTarget(helper.ID)})
	if err != nil {
		t.Fatal(err)
	}
	prepareThreadFixture(t, ctx, store, thread, "/repo/.amadeus/worktree")
	engines := []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: p.Capabilities{Resume: true, Interrupt: p.InterruptTurn}}}
	queries := make(chan []string)
	answers := make(chan []p.Observation)
	observe := func(ctx context.Context, ids []string) ([]p.Observation, error) {
		select {
		case queries <- ids:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		select {
		case answer := <-answers:
			return answer, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	wire := fixture.connect(t, ctx, 1, engines)
	dispatch := wire.readNewWorkerDispatch(store)
	wire.persistDispatch(dispatch)
	// A crash can occur after admission and before even its first receipt.
	wire.close()
	wire = fixture.connect(t, ctx, 1, engines, observe)
	awaitQuery := func() {
		t.Helper()
		select {
		case ids := <-queries:
			if len(ids) != 1 || ids[0] != dispatch.CommandID {
				t.Fatal("admitted command lost its original Run", ids)
			}
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	awaitQuery()
	// The fact reader can commit newer evidence while the observation is in flight.
	handle := &p.SessionHandle{EngineID: "fake", SessionID: dispatch.Execution.SessionID, NativeID: "original-native"}
	wire.publishFact("accepted", p.Receipt{Execution: dispatch.Execution, CommandID: dispatch.CommandID, InstanceID: "instance", Admission: p.Accepted, Handle: handle})
	started := p.Event{Execution: dispatch.Execution, CommandID: dispatch.CommandID, InstanceID: "instance", Seq: 2, OccurredAt: time.Now().UTC(), Kind: p.ActivityStarted}
	wire.publishFact("started", started)
	observation := p.Observation{Execution: dispatch.Execution, InstanceID: "instance", LastSeq: 1, State: "running", Handle: handle}
	answer := func(value p.Observation) {
		t.Helper()
		select {
		case answers <- []p.Observation{value}:
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	answer(observation)
	awaitQuery()
	run, err := store.Run(ctx, dispatch.Execution.RunID)
	if err != nil || run.State != "unknown" || !run.NeedsReconcile || !run.CapacityHeld || !run.ThreadHeld {
		t.Fatal("observation older than the accepted event cleared uncertainty", run, err)
	}
	observation.LastSeq = started.Seq
	answer(observation)
	for {
		run, err = store.Run(ctx, dispatch.Execution.RunID)
		if err != nil {
			t.Fatal(err)
		}
		if run.State == "running" && !run.NeedsReconcile {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("fresh observation did not resolve uncertainty", ctx.Err())
		case <-time.After(5 * time.Millisecond):
		}
	}
	result := p.Result{Execution: dispatch.Execution, CommandID: dispatch.CommandID, InstanceID: "instance", Seq: 3, OccurredAt: time.Now().UTC(), State: p.Completed, Output: "原结果", Handle: handle, Stop: &p.StopEvidence{Mode: p.InterruptProcess, ActivityStopped: true, Root: p.ExitNotApplicable, Workload: p.ExitNotApplicable}}
	// The executor commits before notifying the app. The next connection
	// can consume the original pending result and replay its notification.
	wire.persistResult("pending-result", result)
	wire.close()
	wire = fixture.connect(t, ctx, 1, engines, observe)
	awaitQuery()
	wire.notifyResult("pending-result", result.CommandID)
	wire.send("pending-result", p.LocalResultReady{CommandID: result.CommandID})
	wire.publishResult("same-fact-new-notification", result)
	run, err = store.Run(ctx, dispatch.Execution.RunID)
	if err != nil || run.Result == nil || run.Result.Output != "原结果" || run.State != "completed" || run.CapacityHeld || run.ThreadHeld {
		t.Fatal(run, err)
	}
	detail, err := store.Thread(ctx, thread.Thread.ID)
	if err != nil || len(detail.Posts) != 2 || len(detail.ThreadAgents) != 1 || detail.ThreadAgents[0].SessionID != handle.SessionID || detail.Posts[1].Author.ID != dispatch.Execution.AgentID || detail.Posts[1].Body != result.Output || detail.Posts[0].Work.State != "completed" {
		t.Fatal("recovery republished output or replaced a Thread Agent", detail, err)
	}
	// Closing the link cancels the still-blocked observation and joins dispatch.
	wire.close()
}
