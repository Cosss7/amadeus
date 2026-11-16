package runtime

import (
	"context"
	"errors"
	"testing"
	"time"

	p "github.com/Cosss7/tina/packages/protocol"
	"github.com/Cosss7/tina/services/tinad/internal/engine"
	"github.com/Cosss7/tina/services/tinad/internal/engine/fake"
)

type heldSubmitDriver struct {
	*fake.Driver
	submitting chan struct{}
	release    chan struct{}
}

func (d *heldSubmitDriver) Create(ctx context.Context, options engine.OpenOptions) (engine.Session, error) {
	session, err := d.Driver.Create(ctx, options)
	if err != nil {
		return nil, err
	}
	return &heldSubmitSession{Session: session.(*fake.Session), submitting: d.submitting, release: d.release}, nil
}

type heldSubmitSession struct {
	*fake.Session
	submitting chan struct{}
	release    chan struct{}
}

func (s *heldSubmitSession) Submit(ctx context.Context, input p.Input) (p.Receipt, error) {
	close(s.submitting)
	select {
	case <-ctx.Done():
		return p.Receipt{}, ctx.Err()
	case <-s.release:
		return s.Session.Submit(ctx, input)
	}
}

func TestFrozenInputAndNativeIdentitySurviveAReleasedInstance(t *testing.T) {
	config := testConfig(t)
	gitFixture(t, config.Roots[0])
	driver := &heldSubmitDriver{Driver: fake.New(), submitting: make(chan struct{}), release: make(chan struct{})}
	registry := &engine.Registry{}
	if err := registry.Register(driver); err != nil {
		t.Fatal(err)
	}
	r, err := New(config, registry, []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: driver.Definition().Capabilities}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	d := testDispatch(config)
	d.Input = "冻结的 Thread 输入\n\n```text\n原样保留代码和空白。\n```\n"
	d.Workspace = &p.WorkspaceRequest{ID: "thread"}
	if err := r.Handle(context.Background(), &d); err != nil {
		t.Fatal(err)
	}
	select {
	case <-driver.submitting:
	case <-time.After(4 * time.Second):
		t.Fatal("engine never reached submission")
	}
	opened, exists, err := r.journal.get(d.CommandID)
	if err != nil || !exists || opened.Handle == nil || opened.Receipt.InstanceID == "" || opened.Stage != "submitting" || len(driver.History(opened.Handle.NativeID)) != 0 {
		t.Fatal("confirmed native identity was not durable before submission", opened, err)
	}
	close(driver.release)
	started := waitRecord(t, r, func(rec record) bool { return rec.Started })
	if history := driver.History(started.Handle.NativeID); len(history) != 1 || history[0] != d.Input {
		t.Fatal("workspace setup changed frozen input", history)
	}
	r.mu.Lock()
	session := r.sessions[d.Execution.SessionID]
	r.mu.Unlock()
	if err := session.(interface{ Fail(string, p.Failure) error }).Fail(d.Execution.ActivityID, p.Failure{Code: "controlled_failure", Message: "controlled failure"}); err != nil {
		t.Fatal(err)
	}
	ended := waitRecord(t, r, func(rec record) bool { return rec.Result != nil && rec.Cleanup != nil && rec.Cleanup.ConfirmsStop() })
	if ended.Result.State != p.Failed || ended.Result.Handle == nil || ended.Handle.NativeID != opened.Handle.NativeID {
		t.Fatal(ended)
	}
	next := d
	next.CommandID, next.Execution.RunID, next.Execution.ActivityID, next.Input = "continue", "next-run", "next-activity", "原会话获得下一轮输入。"
	next.Resume = ended.Handle
	if err := r.Handle(context.Background(), &next); err != nil {
		t.Fatal(err)
	}
	continued := waitCommand(t, r, next.CommandID, func(rec record) bool { return rec.Started })
	if continued.Handle == nil || continued.Handle.NativeID != ended.Handle.NativeID || continued.Receipt.InstanceID == ended.Receipt.InstanceID || continued.Workspace.Cwd != ended.Workspace.Cwd {
		t.Fatal("continuation replaced native history or workspace", continued)
	}
	if history := driver.History(ended.Handle.NativeID); len(history) != 2 || history[1] != next.Input {
		t.Fatal("continuation did not submit exact incremental input", history)
	}
}

type failedConstructionDriver struct {
	*fake.Driver
	unproven bool
}

func (d *failedConstructionDriver) Create(ctx context.Context, options engine.OpenOptions) (engine.Session, error) {
	session, err := d.Driver.Create(ctx, options)
	if err != nil {
		return nil, err
	}
	proof, closeErr := session.Close(ctx)
	if d.unproven {
		proof.Root, proof.Workload = p.ExitUnproven, p.ExitUnproven
	}
	return nil, engine.FailedOpen(errors.Join(errors.New("construction rejected"), closeErr), session.Info(), proof)
}

func TestConstructorStopEvidenceControlsAdmissionAndResourceRelease(t *testing.T) {
	for _, unproven := range []bool{false, true} {
		label := "proven"
		if unproven {
			label = "unproven"
		}
		t.Run(label, func(t *testing.T) {
			config := testConfig(t)
			driver := &failedConstructionDriver{Driver: fake.New(), unproven: unproven}
			registry := &engine.Registry{}
			if err := registry.Register(driver); err != nil {
				t.Fatal(err)
			}
			r, err := New(config, registry, []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: driver.Definition().Capabilities}})
			if err != nil {
				t.Fatal(err)
			}
			defer r.Close()
			d := testDispatch(config)
			if err := r.Handle(context.Background(), &d); err != nil {
				t.Fatal(err)
			}
			rec := waitRecord(t, r, func(rec record) bool { return rec.Receipt.Failure != nil })
			if rec.Handle == nil || rec.Receipt.Handle == nil || rec.Receipt.Handle.NativeID != rec.Handle.NativeID || rec.Receipt.InstanceID == "" || rec.Receipt.Stop == nil || rec.Receipt.Stop.ConfirmsStop() == unproven {
				t.Fatal("constructor resource evidence was discarded", rec)
			}
			r.mu.Lock()
			held := r.active[d.CommandID]
			r.mu.Unlock()
			if unproven && (rec.Receipt.Admission != p.Unknown || !held) || !unproven && (rec.Receipt.Admission != p.Rejected || held) {
				t.Fatal("unproven cleanup was released or proven cleanup leaked capacity", rec, held)
			}
		})
	}
}

func TestCleanupPersistenceFailureKeepsCapacityUntilReconciled(t *testing.T) {
	config := testConfig(t)
	r, _ := deliveryRuntime(t, config)
	d := testDispatch(config)
	if err := r.Handle(context.Background(), &d); err != nil {
		t.Fatal(err)
	}
	started := waitRecord(t, r, func(rec record) bool { return rec.Started })
	if _, err := r.journal.db.Exec(`create trigger reject_cleanup before update on command
 when instr(new.body,'"cleanup":')>0 begin select raise(abort,'injected cleanup write failure'); end`); err != nil {
		t.Fatal(err)
	}
	r.mu.Lock()
	session := r.sessions[d.Execution.SessionID]
	r.mu.Unlock()
	if err := session.(interface{ Complete(string, string) error }).Complete(d.Execution.ActivityID, "known terminal output"); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() { r.wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(4 * time.Second):
		t.Fatal("terminal collection did not finish")
	}
	rec, _, err := r.journal.get(d.CommandID)
	r.mu.Lock()
	held := r.active[d.CommandID]
	r.mu.Unlock()
	if err != nil || rec.Result == nil || rec.Result.Output != "known terminal output" || rec.Cleanup != nil || !held {
		t.Fatal("failed cleanup write silently released capacity", rec, held, err)
	}
	if _, err := r.journal.db.Exec("drop trigger reject_cleanup"); err != nil {
		t.Fatal(err)
	}
	if err := r.Handle(context.Background(), &p.ReconcileRequest{NodeID: config.NodeID, RequestID: "cleanup-reconciliation", Known: []p.Cursor{{Execution: d.Execution, InstanceID: started.Receipt.InstanceID, LastSeq: rec.LastSeq}}}); err != nil {
		t.Fatal(err)
	}
	rec, _, err = r.journal.get(d.CommandID)
	r.mu.Lock()
	held = r.active[d.CommandID]
	r.mu.Unlock()
	if err != nil || rec.Cleanup == nil || !rec.Cleanup.ConfirmsStop() || held {
		t.Fatal("reconciliation did not durably confirm released runtime", rec, held, err)
	}
}
