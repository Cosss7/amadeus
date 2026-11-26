package executor

import (
	"context"
	"log"
	"sync/atomic"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/fake"
)

type retryCloseDriver struct{ *fake.Driver }

func (d *retryCloseDriver) Create(ctx context.Context, options engine.OpenOptions) (engine.Session, error) {
	session, err := d.Driver.Create(ctx, options)
	if err != nil {
		return nil, err
	}
	return &retryCloseSession{
		Session: session.(*fake.Session), retryStarted: make(chan struct{}),
		retryMayFinish: make(chan struct{}),
	}, nil
}

type retryCloseSession struct {
	*fake.Session
	calls, closing atomic.Int32
	concurrent     atomic.Bool
	retryStarted   chan struct{}
	retryMayFinish chan struct{}
}

func (s *retryCloseSession) Close(ctx context.Context) (p.StopEvidence, error) {
	if s.closing.Add(1) != 1 {
		s.concurrent.Store(true)
	}
	defer s.closing.Add(-1)
	switch s.calls.Add(1) {
	case 1:
		return p.StopEvidence{Mode: p.InterruptProcess, Root: p.ExitUnproven, Workload: p.ExitUnproven}, nil
	case 2:
		close(s.retryStarted)
		select {
		case <-ctx.Done():
			return p.StopEvidence{}, ctx.Err()
		case <-s.retryMayFinish:
		}
	}
	return s.Session.Close(ctx)
}

func runtimeWithUnprovenTerminal(t *testing.T) (*executorFixture, record, *retryCloseSession) {
	t.Helper()
	config := testConfig(t)
	driver := &retryCloseDriver{Driver: fake.New()}
	registry := &engine.Registry{}
	if err := registry.Register(driver); err != nil {
		t.Fatal(err)
	}
	r, err := newExecutorFixture(config, registry, []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: driver.Definition().Capabilities}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.Close() })
	dispatch := testDispatch(config)
	if err := r.Handle(t.Context(), &dispatch); err != nil {
		t.Fatal(err)
	}
	waitRecord(t, r, func(rec record) bool { return rec.Started })
	r.mu.Lock()
	session := r.sessions[dispatch.Execution.SessionID].Session.(*retryCloseSession)
	r.mu.Unlock()
	if err := session.Complete(dispatch.Execution.ActivityID, "original result"); err != nil {
		t.Fatal(err)
	}
	result := waitRecord(t, r, func(rec record) bool { return rec.Result != nil })
	if result.Cleanup == nil || result.Cleanup.ConfirmsStop() {
		t.Fatal("fixture did not persist an unresolved terminal", result)
	}
	return r, result, session
}

func waitCleanupSignal(t *testing.T, signal <-chan struct{}) {
	t.Helper()
	select {
	case <-signal:
	case <-time.After(4 * time.Second):
		t.Fatal("cleanup did not reach the expected phase")
	}
}

func TestCleanupRetryLeavesObservationResponsiveAndKeepsCapacityUntilCommit(t *testing.T) {
	r, original, native := runtimeWithUnprovenTerminal(t)
	if _, err := r.database.DB.Exec(`create trigger deny_confirmed_cleanup before update on command
		when new.id='command' and json_extract(new.body,'$.cleanup.root')='not_applicable'
		begin select raise(abort,'injected cleanup persistence failure'); end`); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.database.DB.Exec("drop trigger if exists deny_confirmed_cleanup") })
	var storageFault terminalFactLog
	previousLog := log.Writer()
	log.SetOutput(&storageFault)
	t.Cleanup(func() { log.SetOutput(previousLog) })

	waitCleanupSignal(t, native.retryStarted)
	type observationResult struct {
		observations []p.Observation
		err          error
	}
	observed := make(chan observationResult, 1)
	go func() {
		observations, err := r.ObserveRuns(t.Context(), []string{original.CommandID})
		observed <- observationResult{observations, err}
	}()
	select {
	case reply := <-observed:
		if reply.err != nil || len(reply.observations) != 1 || reply.observations[0].Result == nil ||
			reply.observations[0].Result.Seq != original.Result.Seq {
			t.Fatal("query changed or lost the durable terminal", reply)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("observation waited on the engine cleanup")
	}

	stop := p.Cancel{CommandID: "late-cancel", Execution: original.Execution, InstanceID: original.Receipt.InstanceID, Reason: "late stop"}
	if err := r.Handle(t.Context(), &stop); err != nil {
		t.Fatal(err)
	}
	requested := waitCommand(t, r, stop.CommandID, func(rec record) bool { return rec.Receipt.Admission == p.Admitted })
	if requested.Receipt.Stop != nil || native.calls.Load() != 2 || native.concurrent.Load() {
		t.Fatal("observation or cancellation attempted another native close")
	}
	close(native.retryMayFinish)
	waitRecord(t, r, func(rec record) bool {
		return storageFault.contains("injected cleanup persistence failure")
	})
	r.mu.Lock()
	current, _, err := r.journal.get(original.CommandID)
	held := r.active[original.CommandID]
	r.mu.Unlock()
	if err != nil || !held || current.LastSeq != original.LastSeq {
		t.Fatal("native success released capacity before its proof committed", current, held, err)
	}
	resume := testDispatch(executorFixtureConfig{Config: r.config})
	resume.CommandID, resume.Execution.RunID, resume.Execution.ActivityID = "while-cleaning", "later-run", "later-activity"
	resume.Resume = original.Handle
	if resume.Resume == nil {
		t.Fatal("runtime did not bind the fixture's native handle")
	}
	if err := r.Handle(t.Context(), &resume); err != nil {
		t.Fatal(err)
	}
	rejected := waitCommand(t, r, resume.CommandID, func(rec record) bool { return rec.Receipt.Admission == p.Rejected })
	if rejected.Receipt.Failure.Code != "session_busy" {
		t.Fatal("unproven terminal allowed native reuse", rejected.Receipt)
	}
	if _, err := r.database.DB.Exec("drop trigger deny_confirmed_cleanup"); err != nil {
		t.Fatal(err)
	}
	settled := waitRecord(t, r, func(rec record) bool { return rec.Cleanup != nil && rec.Cleanup.ConfirmsStop() })
	if err := r.Handle(t.Context(), &stop); err != nil {
		t.Fatal(err)
	}
	confirmed := waitCommand(t, r, stop.CommandID, func(rec record) bool { return rec.Receipt.Admission == p.Accepted })
	if !confirmed.Receipt.Stop.ConfirmsRelease(false) {
		t.Fatal("stop acceptance lacked release evidence", confirmed.Receipt)
	}
	r.mu.Lock()
	held = r.active[original.CommandID]
	cached := r.sessions[original.Execution.SessionID]
	r.mu.Unlock()
	if settled.LastSeq != original.LastSeq+1 || settled.Result.Seq != original.Result.Seq ||
		settled.Result.Output != original.Result.Output || held || cached != nil ||
		native.calls.Load() != 2 || native.concurrent.Load() {
		t.Fatal("cleanup rewrote the terminal, lost ownership, or called Close again", settled, held)
	}

	resume.CommandID, resume.Execution.RunID, resume.Execution.ActivityID = "after-cleaning", "ready-run", "ready-activity"
	if err := r.Handle(t.Context(), &resume); err != nil {
		t.Fatal(err)
	}
	resumed := waitCommand(t, r, resume.CommandID, func(rec record) bool { return rec.Started || rec.Receipt.Admission == p.Rejected })
	if !resumed.Started || resumed.Receipt.InstanceID == original.Receipt.InstanceID {
		t.Fatal("next run did not resume on a new native instance", resumed)
	}
}

func TestQuiesceJoinsBackgroundCleanupBeforeClosingTheInstance(t *testing.T) {
	r, original, native := runtimeWithUnprovenTerminal(t)
	waitCleanupSignal(t, native.retryStarted)
	if err := r.Quiesce(); err != nil {
		t.Fatal(err)
	}
	settled, _, err := r.journal.get(original.CommandID)
	if err != nil || settled.Cleanup == nil || !settled.Cleanup.ConfirmsStop() ||
		settled.LastSeq != original.LastSeq+1 || native.calls.Load() != 3 || native.concurrent.Load() {
		t.Fatal("shutdown raced cleanup or lost its stop proof", settled, native.calls.Load(), err)
	}
}

type workspaceStopDriver struct {
	*fake.Driver
	allowClose atomic.Bool
}

func (d *workspaceStopDriver) Create(ctx context.Context, options engine.OpenOptions) (engine.Session, error) {
	session, err := d.Driver.Create(ctx, options)
	if err != nil {
		return nil, err
	}
	return &workspaceStopSession{Session: session.(*fake.Session), allowClose: &d.allowClose}, nil
}

type workspaceStopSession struct {
	*fake.Session
	allowClose *atomic.Bool
}

func (s *workspaceStopSession) Close(ctx context.Context) (p.StopEvidence, error) {
	if s.allowClose.Load() {
		return s.Session.Close(ctx)
	}
	return p.StopEvidence{Mode: p.InterruptProcess, Root: p.ExitUnproven, Workload: p.ExitUnproven}, nil
}

func TestWorkspaceCancelRetriesWhenCloseRemainsUnproven(t *testing.T) {
	config := testConfig(t)
	gitFixture(t, config.Roots[0])
	driver := &workspaceStopDriver{Driver: fake.New()}
	registry := &engine.Registry{}
	if err := registry.Register(driver); err != nil {
		t.Fatal(err)
	}
	r, err := newExecutorFixture(config, registry, []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: driver.Definition().Capabilities}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		driver.allowClose.Store(true)
		r.Close()
	})
	dispatch := testDispatch(config)
	dispatch.Workspace = &p.WorkspaceRequest{ID: "thread"}
	if err := r.Handle(t.Context(), &dispatch); err != nil {
		t.Fatal(err)
	}
	started := waitRecord(t, r, func(rec record) bool { return rec.Started })
	cancel := p.Cancel{CommandID: "stop-workspace", Execution: dispatch.Execution, InstanceID: started.Receipt.InstanceID, Reason: "stop the workspace"}
	if err := r.Handle(t.Context(), &cancel); err != nil {
		t.Fatal(err)
	}
	receipt := waitCommand(t, r, cancel.CommandID, func(rec record) bool {
		r.mu.Lock()
		defer r.mu.Unlock()
		return rec.Receipt.Admission == p.Unknown && !r.cancelTasks[cancel.CommandID]
	}).Receipt
	r.mu.Lock()
	target, _, err := r.journal.get(dispatch.CommandID)
	held := r.active[dispatch.CommandID]
	r.mu.Unlock()
	if err != nil || !held || target.Result != nil || target.ObservedResult != nil ||
		receipt.Stop.ConfirmsRelease(true) || receipt.Failure == nil || receipt.Failure.Code != "stop_unproven" {
		t.Fatal("unproven close settled the cancellation or released the workspace", receipt, target, held, err)
	}

	driver.allowClose.Store(true)
	if err := r.Handle(t.Context(), &cancel); err != nil {
		t.Fatal(err)
	}
	stopped := waitRecord(t, r, func(rec record) bool { return rec.Result != nil && rec.Cleanup.ConfirmsRelease(true) })
	if stopped.Result.State != p.Cancelled || !stopped.Result.Stop.ConfirmsRelease(true) {
		t.Fatal("retry lost the native cancellation or its instance closure", stopped)
	}
}
