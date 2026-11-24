package runtime

import (
	"context"
	"errors"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/fake"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/localdb"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/workspace"
)

type terminalFactLog struct {
	sync.Mutex
	text strings.Builder
}

func (l *terminalFactLog) Write(data []byte) (int, error) {
	l.Lock()
	defer l.Unlock()
	return l.text.Write(data)
}

func (l *terminalFactLog) contains(text string) bool {
	l.Lock()
	defer l.Unlock()
	return strings.Contains(l.text.String(), text)
}

type terminalFactDriver struct {
	*fake.Scripted
	closes  atomic.Int32
	submits atomic.Int32
	creates atomic.Int32
	resumes atomic.Int32
}

type terminalFactSession struct {
	engine.Session
	closes  *atomic.Int32
	submits *atomic.Int32
}

func (d *terminalFactDriver) Create(ctx context.Context, options engine.OpenOptions) (engine.Session, error) {
	d.creates.Add(1)
	session, err := d.Scripted.Create(ctx, options)
	if err != nil {
		return nil, err
	}
	return &terminalFactSession{Session: session, closes: &d.closes, submits: &d.submits}, nil
}

func (d *terminalFactDriver) Resume(ctx context.Context, handle p.SessionHandle, options engine.OpenOptions) (engine.Session, error) {
	d.resumes.Add(1)
	session, err := d.Scripted.Resume(ctx, handle, options)
	if err != nil {
		return nil, err
	}
	return &terminalFactSession{Session: session, closes: &d.closes, submits: &d.submits}, nil
}

func (s *terminalFactSession) Complete(activity, output string) error {
	return s.Session.(interface{ Complete(string, string) error }).Complete(activity, output)
}

func (s *terminalFactSession) SetToolEnvironment(environment map[string]string) error {
	return s.Session.(engine.ToolEnvironmentUpdater).SetToolEnvironment(environment)
}

func (s *terminalFactSession) Interrupt(ctx context.Context, activity string) (p.StopEvidence, error) {
	return s.Session.(engine.Interrupter).Interrupt(ctx, activity)
}

func (s *terminalFactSession) Submit(ctx context.Context, input p.Input) (p.Receipt, error) {
	s.submits.Add(1)
	return s.Session.Submit(ctx, input)
}

func (s *terminalFactSession) Close(ctx context.Context) (p.StopEvidence, error) {
	s.closes.Add(1)
	return s.Session.Close(ctx)
}

func terminalRuntime(t *testing.T, withWorkspace bool) (*runtimeFixture, *terminalFactDriver, p.Dispatch, *terminalFactSession) {
	t.Helper()
	config := testConfig(t)
	if withWorkspace {
		gitFixture(t, config.Roots[0])
	}
	driver := &terminalFactDriver{Scripted: fake.NewScripted()}
	registry := &engine.Registry{}
	if err := registry.Register(driver); err != nil {
		t.Fatal(err)
	}
	r, err := newRuntimeFixture(config, registry, []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: driver.Definition().Capabilities}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.Close() })
	dispatch := testDispatch(config)
	dispatch.Config.Model = "test/wait"
	dispatch.Input = "Read this Thread and return its final reply."
	if withWorkspace {
		dispatch.Workspace = &p.WorkspaceRequest{ID: "thread"}
	}
	if err := r.Handle(context.Background(), &dispatch); err != nil {
		t.Fatal(err)
	}
	waitRecord(t, r, func(rec record) bool { return rec.Started })
	r.mu.Lock()
	session := r.sessions[dispatch.Execution.SessionID].Session.(*terminalFactSession)
	r.mu.Unlock()
	return r, driver, dispatch, session
}

func terminalFault(t *testing.T, r *runtimeFixture, checkpoint bool) *terminalFactLog {
	t.Helper()
	var capture terminalFactLog
	previous := log.Writer()
	log.SetOutput(&capture)
	t.Cleanup(func() { log.SetOutput(previous) })
	statement := `create trigger terminal_fault before insert on outbox when new.result_command_id is not null begin select raise(abort,'terminal storage unavailable'); end`
	if checkpoint {
		statement = `create trigger terminal_fault before update on command when instr(new.body, 'terminal-retention-token')>0 begin select raise(abort,'terminal storage unavailable'); end`
	}
	if _, err := r.journal.db.Exec(statement); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.journal.db.Exec("drop trigger if exists terminal_fault") })
	return &capture
}

func waitTerminalFault(t *testing.T, capture *terminalFactLog) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !capture.contains("terminal storage unavailable") {
		if time.Now().After(deadline) {
			t.Fatal("the intended persistence fault was not reached")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestTerminalPersistenceRecoversWithoutRestartOrRepeatingSideEffects(t *testing.T) {
	for _, checkpoint := range []bool{true, false} {
		name := "checkpoint"
		if !checkpoint {
			name = "final-result"
		}
		t.Run(name, func(t *testing.T) {
			r, driver, dispatch, session := terminalRuntime(t, true)
			started := waitRecord(t, r, func(rec record) bool { return rec.Started })
			output, err := workspace.OutputDir(*started.Workspace, dispatch.Execution.RunID)
			if err != nil {
				t.Fatal(err)
			}
			artifact := filepath.Join(output, "validation.txt")
			if err := os.WriteFile(artifact, []byte("first snapshot"), 0600); err != nil {
				t.Fatal(err)
			}
			capture := terminalFault(t, r, checkpoint)
			if err := session.Complete(dispatch.Execution.ActivityID, "terminal-retention-token"); err != nil {
				t.Fatal(err)
			}
			waitTerminalFault(t, capture)
			if checkpoint && driver.closes.Load() != 0 {
				t.Fatal("cleanup advanced before the terminal checkpoint was durable")
			}
			if !checkpoint {
				saved, _, err := r.journal.get(dispatch.CommandID)
				if err != nil || saved.ObservedResult == nil || saved.Result != nil {
					t.Fatal("failed final write did not retain the native terminal checkpoint", saved, err)
				}
				if err := os.WriteFile(artifact, []byte("changed after snapshot"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := r.journal.db.Exec("drop trigger terminal_fault"); err != nil {
				t.Fatal(err)
			}
			completed := waitRecord(t, r, func(rec record) bool { return rec.Result != nil && rec.Cleanup != nil && rec.Cleanup.ConfirmsStop() })
			if completed.ObservedResult != nil {
				t.Fatal("final result did not retire the terminal checkpoint", completed)
			}
			if completed.Result.Output != "terminal-retention-token" || completed.Result.State != p.Completed || completed.Result.Handle.NativeID != session.Info().Handle.NativeID {
				t.Fatal("storage recovery changed the original terminal fact", completed)
			}
			if driver.closes.Load() != 1 {
				t.Fatal("persistence retries repeated cleanup", driver.closes.Load())
			}
			if len(driver.History(completed.Handle.NativeID)) != 2 {
				t.Fatal("persistence recovery submitted another model input")
			}
			if driver.submits.Load() != 1 || driver.creates.Load() != 1 || driver.resumes.Load() != 0 {
				t.Fatal("persistence recovery repeated native work", driver.submits.Load(), driver.creates.Load(), driver.resumes.Load())
			}
			if completed.Result.Delivery == nil || len(completed.Result.Delivery.Artifacts) != 1 || string(completed.Result.Delivery.Artifacts[0].Data) != "first snapshot" {
				t.Fatal("a final write retry repeated the workspace snapshot", completed.Result.Delivery)
			}
			r.mu.Lock()
			held := r.active[dispatch.CommandID]
			r.mu.Unlock()
			if held {
				t.Fatal("durably completed work still holds node capacity")
			}
			frames, err := r.journal.pending()
			if err != nil {
				t.Fatal(err)
			}
			results := 0
			receiptIDs := make(map[string]string)
			for _, frame := range frames {
				if result, ok := frame.Message.(*p.LocalResultReady); ok && result.CommandID == dispatch.CommandID {
					results++
				}
				if receipt, ok := frame.Message.(*p.Receipt); ok {
					encoded, err := p.Encode("receipt", receipt)
					if err != nil {
						t.Fatal(err)
					}
					if priorID, exists := receiptIDs[string(encoded)]; exists {
						t.Fatalf("receipt for %s queued twice with IDs %s and %s", receipt.CommandID, priorID, frame.ID)
					}
					receiptIDs[string(encoded)] = frame.ID
				}
			}
			if results != 1 {
				t.Fatal("expected one durable original result", results)
			}
		})
	}
}

func TestTerminalCheckpointFailureReportsUnknownAndDrainsDuringShutdown(t *testing.T) {
	r, driver, dispatch, session := terminalRuntime(t, true)
	r.factDrain = time.Second
	capture := terminalFault(t, r, true)
	if err := session.Complete(dispatch.Execution.ActivityID, "terminal-retention-token"); err != nil {
		t.Fatal(err)
	}
	waitTerminalFault(t, capture)
	if err := r.Handle(context.Background(), &p.ReconcileRequest{NodeID: r.config.NodeID, RequestID: "pending-terminal", Known: []p.Cursor{{Execution: dispatch.Execution}}}); err != nil {
		t.Fatal(err)
	}
	frames, err := r.journal.pending()
	if err != nil {
		t.Fatal(err)
	}
	for _, frame := range frames {
		if response, ok := frame.Message.(*p.ReconcileResponse); ok && response.RequestID == "pending-terminal" && response.Observations[0].State != "unknown" {
			t.Fatal("an observed terminal was reported as running", response)
		}
	}
	finished := make(chan error, 1)
	go func() { finished <- r.Close() }()
	<-r.ctx.Done()
	if _, err := r.journal.db.Exec("drop trigger terminal_fault"); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-finished:
		if err != nil {
			t.Fatal("shutdown did not drain the original terminal after storage recovered", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("shutdown failed to finish its fact drain")
	}
	if driver.closes.Load() != 1 || driver.submits.Load() != 1 {
		t.Fatal("shutdown repeated cleanup or native input", driver.closes.Load(), driver.submits.Load())
	}
	restarted := testRuntime(t, runtimeFixtureConfig{Config: r.config, databasePath: r.databasePath})
	defer restarted.Close()
	recovered, _, err := restarted.journal.get(dispatch.CommandID)
	if err != nil || recovered.Result == nil || recovered.Result.Output != "terminal-retention-token" || restarted.active[dispatch.CommandID] {
		t.Fatal("clean shutdown lost its drained result", recovered, err)
	}
}

func TestTerminalDrainTimeoutReportsErrorAndPreservesOnlyDurableEvidence(t *testing.T) {
	for _, checkpoint := range []bool{true, false} {
		name := "no-checkpoint"
		if !checkpoint {
			name = "durable-checkpoint"
		}
		t.Run(name, func(t *testing.T) {
			r, driver, dispatch, session := terminalRuntime(t, true)
			r.factDrain = 100 * time.Millisecond
			capture := terminalFault(t, r, checkpoint)
			if err := session.Complete(dispatch.Execution.ActivityID, "terminal-retention-token"); err != nil {
				t.Fatal(err)
			}
			waitTerminalFault(t, capture)
			started := time.Now()
			if err := r.Close(); !errors.Is(err, ErrUnpersistedFacts) {
				t.Fatal("shutdown silently discarded an unpersisted terminal", err)
			}
			if time.Since(started) > 2*time.Second {
				t.Fatal("terminal persistence blocked shutdown beyond its drain window")
			}
			if driver.closes.Load() != 1 {
				t.Fatal("shutdown repeated terminal cleanup", driver.closes.Load())
			}
			database, err := localdb.Open(r.databasePath, InitSchema)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := database.DB.Exec("drop trigger terminal_fault"); err != nil {
				t.Fatal(err)
			}
			database.Close()
			restarted := testRuntime(t, runtimeFixtureConfig{Config: r.config, databasePath: r.databasePath})
			defer restarted.Close()
			recovered, _, err := restarted.journal.get(dispatch.CommandID)
			if err != nil || recovered.Handle == nil {
				t.Fatal("recovery lost the known native identity", recovered, err)
			}
			if checkpoint {
				if recovered.Result != nil || recovered.ObservedResult != nil || !restarted.active[dispatch.CommandID] || recovered.Receipt.Admission != p.Unknown {
					t.Fatal("restart fabricated a terminal that was never checkpointed", recovered)
				}
			} else if recovered.Result == nil || recovered.Result.Output != "terminal-retention-token" || restarted.active[dispatch.CommandID] {
				t.Fatal("restart did not reuse the durable terminal and cleanup proof", recovered)
			}
		})
	}
}

func TestTerminalFinalWriteRetryKeepsReusableTurnInstance(t *testing.T) {
	r, driver, dispatch, session := terminalRuntime(t, false)
	capture := terminalFault(t, r, false)
	if err := r.Handle(context.Background(), &p.Cancel{CommandID: "stop-turn", Execution: dispatch.Execution, InstanceID: session.Info().InstanceID, Reason: "stop only this activity"}); err != nil {
		t.Fatal(err)
	}
	waitTerminalFault(t, capture)
	if _, err := r.journal.db.Exec("drop trigger terminal_fault"); err != nil {
		t.Fatal(err)
	}
	ended := waitRecord(t, r, func(rec record) bool { return rec.Result != nil })
	if ended.Result.State != p.Cancelled || !ended.Result.Stop.SessionUsable || driver.closes.Load() != 0 {
		t.Fatal("a persistence retry closed a reusable turn instance", ended, driver.closes.Load())
	}
	next := dispatch
	next.CommandID, next.Input, next.Resume = "next-input", "Continue in the same native instance.", ended.Handle
	next.Execution.RunID, next.Execution.ActivityID = "next-run", "next-activity"
	if err := r.Handle(context.Background(), &next); err != nil {
		t.Fatal(err)
	}
	current := waitCommand(t, r, next.CommandID, func(rec record) bool { return rec.Started })
	if current.Receipt.InstanceID != ended.Result.InstanceID || driver.submits.Load() != 2 || driver.creates.Load() != 1 || driver.resumes.Load() != 0 {
		t.Fatal("turn reuse recreated the instance or repeated input", current)
	}
	if err := session.Complete(next.Execution.ActivityID, "continued"); err != nil {
		t.Fatal(err)
	}
	waitCommand(t, r, next.CommandID, func(rec record) bool { return rec.Result != nil })
}

func TestTerminalCheckpointRetryPreservesStopAndLeavesLaterWorkspaceInstanceAlone(t *testing.T) {
	config := testConfig(t)
	gitFixture(t, config.Roots[0])
	driver := &delayedCancelDriver{Driver: fake.New(), release: make(chan struct{}), held: make(chan *p.Result, 1)}
	registry := &engine.Registry{}
	if err := registry.Register(driver); err != nil {
		t.Fatal(err)
	}
	r, err := newRuntimeFixture(config, registry, []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: driver.Definition().Capabilities}})
	if err != nil {
		t.Fatal(err)
	}
	var release sync.Once
	t.Cleanup(func() { release.Do(func() { close(driver.release) }); r.Close() })
	dispatch := testDispatch(config)
	dispatch.Workspace = &p.WorkspaceRequest{ID: "thread"}
	if err := r.Handle(context.Background(), &dispatch); err != nil {
		t.Fatal(err)
	}
	started := waitRecord(t, r, func(rec record) bool { return rec.Started })
	stop := p.Cancel{CommandID: "stop-old", Execution: dispatch.Execution, InstanceID: started.Receipt.InstanceID, Reason: "stop original activity"}
	if err := r.Handle(context.Background(), &stop); err != nil {
		t.Fatal(err)
	}
	select {
	case <-driver.held:
	case <-time.After(3 * time.Second):
		t.Fatal("native result was not held until after independent stop proof")
	}
	waitCommand(t, r, stop.CommandID, func(rec record) bool { return rec.Receipt.Stop != nil && rec.Receipt.Stop.ConfirmsStop() })
	capture := terminalFault(t, r, true)
	if _, err := r.journal.db.Exec(`drop trigger terminal_fault;
create trigger terminal_fault before update on command
when new.id='command' and instr(new.body,'"observedResult":')>0
begin select raise(abort,'terminal storage unavailable'); end`); err != nil {
		t.Fatal(err)
	}
	release.Do(func() { close(driver.release) })
	waitTerminalFault(t, capture)
	next := dispatch
	next.CommandID, next.Execution.RunID, next.Execution.ActivityID = "later", "later-run", "later-activity"
	next.Resume = started.Handle
	if err := r.Handle(context.Background(), &next); err != nil {
		t.Fatal(err)
	}
	current := waitCommand(t, r, next.CommandID, func(rec record) bool { return rec.Started })
	if current.Receipt.InstanceID == started.Receipt.InstanceID || current.Handle.NativeID != started.Handle.NativeID {
		t.Fatal("later activity did not use an independent instance of the original native session", current)
	}
	if err := os.WriteFile(filepath.Join(current.Workspace.Cwd, "main.txt"), []byte("later work is in progress\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := r.journal.db.Exec("drop trigger terminal_fault"); err != nil {
		t.Fatal(err)
	}
	old := waitRecord(t, r, func(rec record) bool { return rec.Result != nil })
	if !old.CancelRequested || old.Cleanup == nil || !old.Cleanup.ConfirmsStop() || old.Handle.NativeID != started.Handle.NativeID {
		t.Fatal("the terminal retry overwrote the durable stop or native binding", old)
	}
	if old.Result.Delivery == nil || old.Result.Delivery.Diff != "" || len(old.Result.Delivery.Artifacts) != 0 || !strings.Contains(old.Result.Delivery.Diagnostic, "后续工作") {
		t.Fatal("the old terminal sampled files belonging to later work", old.Result.Delivery)
	}
	r.mu.Lock()
	newRecord, _, err := r.journal.get(next.CommandID)
	newSession := r.sessions[next.Execution.SessionID]
	r.mu.Unlock()
	if err != nil || newRecord.Result != nil || newSession == nil || newSession.Info().InstanceID != current.Receipt.InstanceID {
		t.Fatal("the old terminal closed or settled the later instance", newRecord, err)
	}
	if err := newSession.Session.(interface{ Complete(string, string) error }).Complete(next.Execution.ActivityID, "later complete"); err != nil {
		t.Fatal(err)
	}
	waitCommand(t, r, next.CommandID, func(rec record) bool { return rec.Result != nil })
}

type pressuredTerminalDriver struct {
	*fake.Driver
	session *pressuredTerminalSession
}

type pressuredTerminalSession struct {
	*fake.Session
	updates chan engine.Update
	flood   sync.Mutex
}

func (d *pressuredTerminalDriver) Create(ctx context.Context, options engine.OpenOptions) (engine.Session, error) {
	base, err := d.Driver.Create(ctx, options)
	if err != nil {
		return nil, err
	}
	session := &pressuredTerminalSession{Session: base.(*fake.Session), updates: make(chan engine.Update, 1)}
	d.session = session
	go func() {
		defer close(session.updates)
		for update := range base.Updates() {
			session.updates <- update
			if update.Result != nil {
				session.flood.Lock()
				for i := 0; i < 1024; i++ {
					session.updates <- engine.Update{Event: &p.Event{Execution: update.Result.Execution, InstanceID: update.Result.InstanceID, CommandID: update.Result.CommandID, Seq: update.Result.Seq + uint64(i) + 1, OccurredAt: time.Now().UTC(), Kind: p.MessageText, Text: "late notification"}}
				}
				session.flood.Unlock()
			}
		}
	}()
	return session, nil
}

func (s *pressuredTerminalSession) Updates() <-chan engine.Update { return s.updates }
func (s *pressuredTerminalSession) Close(ctx context.Context) (p.StopEvidence, error) {
	s.flood.Lock()
	defer s.flood.Unlock()
	return s.Session.Close(ctx)
}

func TestTerminalDrainTimeoutConsumesNotificationsNeededByEngineClose(t *testing.T) {
	config := testConfig(t)
	driver := &pressuredTerminalDriver{Driver: fake.New()}
	registry := &engine.Registry{}
	if err := registry.Register(driver); err != nil {
		t.Fatal(err)
	}
	r, err := newRuntimeFixture(config, registry, []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: driver.Definition().Capabilities}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.Close() })
	r.factDrain = 100 * time.Millisecond
	dispatch := testDispatch(config)
	if err := r.Handle(context.Background(), &dispatch); err != nil {
		t.Fatal(err)
	}
	waitRecord(t, r, func(rec record) bool { return rec.Started })
	capture := terminalFault(t, r, true)
	if err := driver.session.Complete(dispatch.Execution.ActivityID, "terminal-retention-token"); err != nil {
		t.Fatal(err)
	}
	waitTerminalFault(t, capture)
	finished := make(chan error, 1)
	go func() { finished <- r.Close() }()
	select {
	case err := <-finished:
		if !errors.Is(err, ErrUnpersistedFacts) {
			t.Fatal("shutdown lost its unsaved-fact error", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("engine Close deadlocked on its bounded Updates channel")
	}
}

type shutdownProofDriver struct {
	*fake.Driver
	session *shutdownProofSession
}

type shutdownProofSession struct {
	*fake.Session
	closes atomic.Int32
}

func (d *shutdownProofDriver) Create(ctx context.Context, options engine.OpenOptions) (engine.Session, error) {
	session, err := d.Driver.Create(ctx, options)
	if err != nil {
		return nil, err
	}
	d.session = &shutdownProofSession{Session: session.(*fake.Session)}
	return d.session, nil
}

func (s *shutdownProofSession) Close(ctx context.Context) (p.StopEvidence, error) {
	proof, err := s.Session.Close(ctx)
	if s.closes.Add(1) == 1 {
		return p.StopEvidence{Mode: p.InterruptProcess, ActivityStopped: true, Root: p.ExitUnproven, Workload: p.ExitUnproven}, errors.New("first cleanup observation unavailable")
	}
	return proof, err
}

func TestShutdownNewCleanupEvidenceMustPersistBeforeReportingSuccess(t *testing.T) {
	config := testConfig(t)
	driver := &shutdownProofDriver{Driver: fake.New()}
	registry := &engine.Registry{}
	if err := registry.Register(driver); err != nil {
		t.Fatal(err)
	}
	r, err := newRuntimeFixture(config, registry, []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: driver.Definition().Capabilities}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.Close() })
	r.factDrain = 100 * time.Millisecond
	dispatch := testDispatch(config)
	if err := r.Handle(context.Background(), &dispatch); err != nil {
		t.Fatal(err)
	}
	waitRecord(t, r, func(rec record) bool { return rec.Started })
	if err := driver.session.Complete(dispatch.Execution.ActivityID, "original completed output"); err != nil {
		t.Fatal(err)
	}
	waitRecord(t, r, func(rec record) bool { return rec.Result != nil && rec.Cleanup != nil && !rec.Cleanup.ConfirmsStop() })
	terminalFault(t, r, false)
	if _, err := r.journal.db.Exec(`drop trigger terminal_fault;
create trigger terminal_fault before update on command when instr(new.body,'"cleanup":')>0
begin select raise(abort,'terminal storage unavailable'); end`); err != nil {
		t.Fatal(err)
	}
	if err := r.Close(); !errors.Is(err, ErrUnpersistedFacts) {
		t.Fatal("shutdown reported success without saving its new cleanup proof", err)
	}
	if driver.session.closes.Load() != 2 {
		t.Fatal("a shutdown persistence retry repeated Close", driver.session.closes.Load())
	}
}
