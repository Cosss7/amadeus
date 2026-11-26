package executor

import (
	"context"
	"encoding/json"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/fake"
)

type countedDriver struct {
	*fake.Driver
	creates atomic.Int32
}

func (d *countedDriver) Create(ctx context.Context, o engine.OpenOptions) (engine.Session, error) {
	d.creates.Add(1)
	return d.Driver.Create(ctx, o)
}

func TestLateOriginalDispatchInheritsExactCancellationBeforeAnyFactoryCall(t *testing.T) {
	config := testConfig(t)
	driver := &countedDriver{Driver: fake.New()}
	registry := &engine.Registry{}
	if err := registry.Register(driver); err != nil {
		t.Fatal(err)
	}
	r, err := newExecutorFixture(config, registry, []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: driver.Definition().Capabilities}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	d := testDispatch(config)
	cancel := p.Cancel{CommandID: "stop-original", Execution: d.Execution, Reason: "stop before original arrives"}
	if err := r.Handle(context.Background(), &cancel); err != nil {
		t.Fatal(err)
	}
	if err := r.Handle(context.Background(), &d); err != nil {
		t.Fatal(err)
	}
	ended := waitRecord(t, r, func(rec record) bool { return rec.Result != nil })
	if !ended.Result.SessionNotCreated || ended.Result.State != p.Cancelled || ended.Result.Handle != nil || driver.creates.Load() != 0 {
		t.Fatal("cancelled admission constructed an engine", ended, driver.creates.Load())
	}
	stop := waitCommand(t, r, cancel.CommandID, func(rec record) bool { return rec.Receipt.Admission == p.Accepted })
	if stop.Receipt.Stop == nil || !stop.Receipt.Stop.ConfirmsStop() {
		t.Fatal("cancel receipt lost original absence stop proof", stop)
	}
	if err := r.Handle(context.Background(), &cancel); err != nil {
		t.Fatal(err)
	}
	changed := cancel
	changed.Reason = "changed body"
	if r.Handle(context.Background(), &changed) == nil {
		t.Fatal("cancel identity conflict accepted")
	}
	next := d
	next.CommandID = "first-real-input"
	next.Execution.RunID = "next-run"
	next.Execution.ActivityID = "next-activity"
	if err := r.Handle(context.Background(), &next); err != nil {
		t.Fatal(err)
	}
	current := waitCommand(t, r, next.CommandID, func(rec record) bool { return rec.Started })
	if current.CancelRequested || current.Result != nil || driver.creates.Load() != 1 {
		t.Fatal("old stop affected first real input", current, driver.creates.Load())
	}
	unknown := d
	unknown.CommandID = "late-unknown"
	unknown.Execution.RunID = "unknown-run"
	unknown.Execution.ActivityID = "unknown-activity"
	unknown.Execution.SessionID = "unknown-session"
	if err := r.Handle(context.Background(), &p.Cancel{CommandID: "stop-unobserved-instance", Execution: unknown.Execution, InstanceID: "missing-original-instance", Reason: "stop known but unobserved instance"}); err != nil {
		t.Fatal(err)
	}
	if err := r.Handle(context.Background(), &unknown); err != nil {
		t.Fatal(err)
	}
	unobserved := waitCommand(t, r, unknown.CommandID, func(rec record) bool { return rec.Receipt.Admission == p.Unknown })
	if unobserved.Result != nil || !unobserved.CancelRequested || driver.creates.Load() != 1 {
		t.Fatal("late dispatch created a replacement for unknown stopped instance", unobserved, driver.creates.Load())
	}
}

type lostFactsDriver struct {
	*fake.Driver
	session *lostFactsSession
}
type lostFactsSession struct {
	*fake.Session
	updates   chan engine.Update
	uncertain atomic.Bool
}

func (d *lostFactsDriver) Create(ctx context.Context, o engine.OpenOptions) (engine.Session, error) {
	base, err := d.Driver.Create(ctx, o)
	if err != nil {
		return nil, err
	}
	d.session = &lostFactsSession{Session: base.(*fake.Session), updates: make(chan engine.Update)}
	return d.session, nil
}
func (s *lostFactsSession) Updates() <-chan engine.Update { return s.updates }
func (s *lostFactsSession) Info() engine.SessionInfo {
	info := s.Session.Info()
	info.Uncertain = s.uncertain.Load()
	return info
}
func (s *lostFactsSession) Interrupt(ctx context.Context, activity string) (p.StopEvidence, error) {
	return s.Session.Close(ctx)
}
func (s *lostFactsSession) loseFacts() { s.uncertain.Store(true); close(s.updates) }

func TestClosedUnknownStreamStopsWithoutResultAndProofSurvivesAtomicFailureAndRestart(t *testing.T) {
	config := testConfig(t)
	config.MaxConcurrent = 1
	driver := &lostFactsDriver{Driver: fake.New()}
	registry := &engine.Registry{}
	if err := registry.Register(driver); err != nil {
		t.Fatal(err)
	}
	r, err := newExecutorFixture(config, registry, []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: driver.Definition().Capabilities}})
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if r != nil {
			r.Close()
		}
	}()
	d := testDispatch(config)
	if err := r.Handle(context.Background(), &d); err != nil {
		t.Fatal(err)
	}
	accepted := waitRecord(t, r, func(rec record) bool { return rec.Receipt.Admission == p.Accepted })
	driver.session.loseFacts()
	uncertain := waitRecord(t, r, func(rec record) bool { return rec.hasIssue(p.PhaseObserve) })
	if uncertain.Receipt.Admission != p.Accepted || uncertain.Issues[0].Failure.Code != "stream_closed" {
		t.Fatal("observation failure changed the input receipt", uncertain)
	}
	if _, err := r.journal.db.Exec("create trigger fail_stop_commit before update on command when new.id='stop' begin select raise(abort,'stop transaction failed'); end"); err != nil {
		t.Fatal(err)
	}
	cancel := p.Cancel{CommandID: "stop", Execution: d.Execution, InstanceID: accepted.Receipt.InstanceID, Reason: "stop uncertain activity"}
	if err := r.Handle(context.Background(), &cancel); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		r.mu.Lock()
		running := r.cancelTasks[cancel.CommandID]
		r.mu.Unlock()
		if !running {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("cancel task did not finish")
		}
		time.Sleep(10 * time.Millisecond)
	}
	r.mu.Lock()
	failed, _, _ := r.journal.get(d.CommandID)
	cancellation, _, _ := r.journal.get(cancel.CommandID)
	held := r.active[d.CommandID]
	r.mu.Unlock()
	if failed.Result != nil || failed.Cleanup != nil || failed.Stage == "stopped" || !held || cancellation.Receipt.Admission != p.Admitted {
		t.Fatal("partial stop proof escaped failed transaction", failed, cancellation, held)
	}
	if _, err := r.journal.db.Exec("drop trigger fail_stop_commit"); err != nil {
		t.Fatal(err)
	}
	if err := r.Handle(context.Background(), &cancel); err != nil {
		t.Fatal(err)
	}
	confirmed := waitCommand(t, r, cancel.CommandID, func(rec record) bool { return rec.Receipt.Admission == p.Accepted })
	r.mu.Lock()
	stopped, _, _ := r.journal.get(d.CommandID)
	held = r.active[d.CommandID]
	cached := r.sessions[d.Execution.SessionID]
	r.mu.Unlock()
	if confirmed.Receipt.Stop == nil || !confirmed.Receipt.Stop.ConfirmsStop() || stopped.Result != nil || stopped.Stage != "stopped" || stopped.Cleanup == nil || stopped.LastSeq != accepted.LastSeq || held || cached != nil {
		t.Fatal("unknown stream stop invented result or lost durable proof", confirmed, stopped, held, cached)
	}
	frames, err := r.journal.pending()
	if err != nil {
		t.Fatal(err)
	}
	for _, frame := range frames {
		if event, ok := frame.Message.(*p.Event); ok && event.Execution == d.Execution {
			t.Fatal("runtime invented native sequence evidence", event)
		}
	}
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	r = testExecutor(t, config)
	if len(r.active) != 0 {
		t.Fatal("stopped command reoccupied capacity on restart", r.active)
	}
	if err := r.Handle(context.Background(), &cancel); err != nil {
		t.Fatal(err)
	}
	loaded, _, err := r.journal.get(cancel.CommandID)
	if err != nil || loaded.Receipt.Stop == nil || !loaded.Receipt.Stop.ConfirmsStop() {
		t.Fatal(loaded, err)
	}
	next := d
	next.CommandID = "next"
	next.Execution.RunID = "next-run"
	next.Execution.ActivityID = "next-activity"
	next.Execution.SessionID = "next-session"
	if err := r.Handle(context.Background(), &next); err != nil {
		t.Fatal(err)
	}
	waitCommand(t, r, "next", func(rec record) bool { return rec.Result != nil })
}

func TestShutdownReleasesUnobservedActivityWithoutChangingAcceptance(t *testing.T) {
	config := testConfig(t)
	driver := &lostFactsDriver{Driver: fake.New()}
	registry := &engine.Registry{}
	if err := registry.Register(driver); err != nil {
		t.Fatal(err)
	}
	r, err := newExecutorFixture(config, registry, []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: driver.Definition().Capabilities}})
	if err != nil {
		t.Fatal(err)
	}
	d := testDispatch(config)
	if err := r.Handle(context.Background(), &d); err != nil {
		t.Fatal(err)
	}
	waitRecord(t, r, func(rec record) bool { return rec.Receipt.Admission == p.Accepted })
	observations, err := r.ObserveRuns(context.Background(), []string{d.CommandID})
	if err != nil || len(observations) != 1 || observations[0].State != "accepted" {
		t.Fatal("accepted input without a start event was not observable", observations, err)
	}
	close(driver.session.updates) // The native session still reports a healthy snapshot.
	waitRecord(t, r, func(rec record) bool { return rec.hasIssue(p.PhaseObserve) })
	observations, err = r.ObserveRuns(context.Background(), []string{d.CommandID})
	if err != nil || len(observations) != 1 || observations[0].State != "unknown" {
		t.Fatal("a closed event stream still claimed live observation", observations, err)
	}
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	r = testExecutor(t, config)
	defer r.Close()
	rec, _, err := r.journal.get(d.CommandID)
	if err != nil || rec.Receipt.Admission != p.Accepted || rec.Result != nil || !rec.Cleanup.ConfirmsRelease(true) || len(r.active) != 0 {
		t.Fatal("shutdown failed to save release independently of the result", rec, err)
	}
	if len(rec.Issues) != 2 || rec.Issues[0].Failure.Code != "stream_closed" || rec.Issues[1].Failure.Code != "result_unconfirmed" {
		t.Fatal("shutdown lost the original diagnostic", rec.Issues)
	}
}

func TestPreconstructionCancellationWithResumeDoesNotDenyExistingNativeSession(t *testing.T) {
	config := testConfig(t)
	r := testExecutor(t, config)
	defer r.Close()
	d := testDispatch(config)
	d.Resume = &p.SessionHandle{EngineID: "fake", SessionID: d.Execution.SessionID, NativeID: "existing-native"}
	fingerprint, err := p.Encode("command", d)
	if err != nil {
		t.Fatal(err)
	}
	rec := record{Kind: "dispatch", Stage: "admitted", CommandID: d.CommandID, Execution: d.Execution, Fingerprint: string(fingerprint), Receipt: p.Receipt{CommandID: d.CommandID, Execution: d.Execution, Admission: p.Admitted}}
	r.mu.Lock()
	err = r.journal.put(rec, rec.Receipt)
	r.active[d.CommandID] = true
	r.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	if err := r.Handle(context.Background(), &p.Cancel{CommandID: "cancel", Execution: d.Execution, Reason: "cancel before resume"}); err != nil {
		t.Fatal(err)
	}
	ended := waitRecord(t, r, func(rec record) bool { return rec.Result != nil })
	if ended.Result.SessionNotCreated {
		data, _ := json.Marshal(ended)
		t.Fatal("resume cancellation denied existing history", string(data))
	}
}

type delayedCancelDriver struct {
	*fake.Driver
	release chan struct{}
	held    chan *p.Result
}
type delayedCancelSession struct {
	*fake.Session
	updates chan engine.Update
}

func (d *delayedCancelDriver) Create(ctx context.Context, o engine.OpenOptions) (engine.Session, error) {
	base, err := d.Driver.Create(ctx, o)
	if err != nil {
		return nil, err
	}
	session := &delayedCancelSession{Session: base.(*fake.Session), updates: make(chan engine.Update, 16)}
	go func() {
		defer close(session.updates)
		for update := range base.Updates() {
			if update.Result != nil && update.Result.State == p.Cancelled {
				d.held <- update.Result
				<-d.release
			}
			session.updates <- update
		}
	}()
	return session, nil
}
func (s *delayedCancelSession) Updates() <-chan engine.Update { return s.updates }

func TestWorkspaceLateCancelledResultCannotCloseNextNativeInstance(t *testing.T) {
	config := testConfig(t)
	gitFixture(t, config.Roots[0])
	driver := &delayedCancelDriver{Driver: fake.New(), release: make(chan struct{}), held: make(chan *p.Result, 1)}
	registry := &engine.Registry{}
	if err := registry.Register(driver); err != nil {
		t.Fatal(err)
	}
	r, err := newExecutorFixture(config, registry, []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: driver.Definition().Capabilities}})
	if err != nil {
		t.Fatal(err)
	}
	var release sync.Once
	defer func() { release.Do(func() { close(driver.release) }); r.Close() }()
	d := testDispatch(config)
	d.Workspace = &p.WorkspaceRequest{ID: "thread"}
	if err := r.Handle(context.Background(), &d); err != nil {
		t.Fatal(err)
	}
	started := waitRecord(t, r, func(rec record) bool { return rec.Started })
	command := p.Cancel{CommandID: "cancel", Execution: d.Execution, InstanceID: started.Receipt.InstanceID, Reason: "stop first"}
	if err := r.Handle(context.Background(), &command); err != nil {
		t.Fatal(err)
	}
	var native *p.Result
	select {
	case native = <-driver.held:
	case <-time.After(4 * time.Second):
		t.Fatal("native cancelled result was not held")
	}
	stop := waitCommand(t, r, command.CommandID, func(rec record) bool { return rec.Receipt.Admission == p.Accepted })
	if !stop.Receipt.Stop.ConfirmsRelease(true) {
		t.Fatal("independent cancellation released the workspace without closing its instance", stop)
	}
	next := d
	next.CommandID = "next"
	next.Execution.RunID = "next-run"
	next.Execution.ActivityID = "next-activity"
	next.Resume = started.Handle
	if err := r.Handle(context.Background(), &next); err != nil {
		t.Fatal(err)
	}
	current := waitCommand(t, r, next.CommandID, func(rec record) bool { return rec.Started })
	if current.Receipt.InstanceID == started.Receipt.InstanceID || current.Handle.NativeID != started.Handle.NativeID {
		t.Fatal("workspace stop reused old runtime or lost native history", started, current)
	}
	release.Do(func() { close(driver.release) })
	old := waitRecord(t, r, func(rec record) bool { return rec.Result != nil && rec.Cleanup != nil && !rec.Cleanup.SessionUsable })
	if old.Result.Seq != native.Seq || old.Result.State != native.State || old.Result.Delivery == nil || old.Result.Delivery.Diagnostic == "" {
		t.Fatal("late native fact was rewritten or sampled a busy workspace", old, native)
	}
	r.mu.Lock()
	active, _, _ := r.journal.get(next.CommandID)
	session := r.sessions[next.Execution.SessionID]
	r.mu.Unlock()
	if active.Result != nil || session == nil || session.Info().InstanceID != current.Receipt.InstanceID {
		t.Fatal("late cleanup closed the next instance", active)
	}
	if err := session.Session.(interface{ Complete(string, string) error }).Complete(next.Execution.ActivityID, "next completed"); err != nil {
		t.Fatal(err)
	}
	waitCommand(t, r, next.CommandID, func(rec record) bool { return rec.Result != nil })
}
