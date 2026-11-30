package executor

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/fake"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/workspace"
)

func deliveryRuntime(t *testing.T, config executorFixtureConfig) (*executorFixture, *fake.Driver) {
	t.Helper()
	driver := fake.New()
	registry := &engine.Registry{}
	if err := registry.Register(driver); err != nil {
		t.Fatal(err)
	}
	r, err := newExecutorFixture(config, registry, []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: driver.Definition().Capabilities}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.Close() })
	return r, driver
}

func TestObservedTerminalSurvivesRestartDuringDeliveryCollection(t *testing.T) {
	config := testConfig(t)
	r := testExecutor(t, config)
	d := testDispatch(config)
	d.Workspace = &p.WorkspaceRequest{ID: "task"}
	fingerprint, err := p.Encode("command", d)
	if err != nil {
		t.Fatal(err)
	}
	result := &p.Result{Execution: d.Execution, InstanceID: "observed-instance", CommandID: d.CommandID, Seq: 2, OccurredAt: time.Now().UTC(), State: p.Completed, Output: "actual engine result before snapshot"}
	resource := &workspace.Resource{ID: "task", ProjectID: d.Execution.ProjectID, Key: workspace.Key(d.Execution.ProjectID, "task"), Repository: config.Roots[0], Cwd: filepath.Join(config.Roots[0], "task-worktree"), BaseRevision: "recorded-initial-head", Ready: true}
	receipt := p.Receipt{CommandID: d.CommandID, Execution: d.Execution, InstanceID: result.InstanceID, Admission: p.Accepted}
	rec := record{Kind: "dispatch", Stage: "collecting_delivery", CommandID: d.CommandID, Execution: d.Execution, Fingerprint: string(fingerprint), Receipt: receipt, Started: true, LastSeq: 1, ObservedResult: result, Workspace: resource}
	if err := r.journal.put(rec, receipt); err != nil {
		t.Fatal(err)
	}
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	r = testExecutor(t, config)
	defer r.Close()
	saved, _, err := r.journal.get(d.CommandID)
	if err != nil || saved.ObservedResult != nil || saved.Result == nil || saved.Result.State != p.Completed || saved.Result.Output != result.Output || saved.Result.Delivery == nil || saved.Result.Delivery.Repository != d.Config.Cwd || saved.Result.Delivery.Diagnostic == "" {
		t.Fatal("observed terminal lost during recovery", saved, err)
	}
	if saved.Cleanup == nil || saved.Cleanup.ConfirmsStop() || !r.active[d.CommandID] {
		t.Fatal("recovery fabricated clean stop", saved)
	}
	frames, err := r.journal.pending()
	if err != nil {
		t.Fatal(err)
	}
	terminal, unknownStop := false, false
	for _, frame := range frames {
		if m, ok := frame.Message.(*p.LocalResultReady); ok && m.CommandID == d.CommandID {
			terminal = true
		}
		if m, ok := frame.Message.(*p.Event); ok && m.CommandID == d.CommandID && m.Kind == p.StopReported {
			unknownStop = !m.Stop.ConfirmsStop()
		}
	}
	if !terminal || !unknownStop {
		t.Fatal("recovery did not durably publish terminal and cleanup facts")
	}
	if err := r.Handle(context.Background(), &d); err != nil {
		t.Fatal(err)
	}
	if len(r.sessions) != 0 {
		t.Fatal("observed terminal was reexecuted")
	}
}

func TestRestartKeepsWorkspaceHeldWithOnlyNativeTurnStop(t *testing.T) {
	for _, checkpoint := range []bool{false, true} {
		t.Run(fmt.Sprintf("checkpoint=%t", checkpoint), func(t *testing.T) {
			config := testConfig(t)
			r := testExecutor(t, config)
			defer r.Close()
			for _, workdir := range []bool{false, true} {
				d := testDispatch(config)
				d.CommandID = fmt.Sprintf("command-workdir-%t", workdir)
				d.Execution.RunID = fmt.Sprintf("run-workdir-%t", workdir)
				d.Execution.SessionID = fmt.Sprintf("session-workdir-%t", workdir)
				instance := fmt.Sprintf("instance-workdir-%t", workdir)
				stop := &p.StopEvidence{Mode: p.InterruptTurn, ActivityStopped: true, SessionUsable: true, Root: p.ExitLive, Workload: p.ExitNotApplicable}
				result := &p.Result{Execution: d.Execution, CommandID: d.CommandID, InstanceID: instance, Seq: 2, OccurredAt: time.Now().UTC(), State: p.Cancelled, Stop: stop}
				receipt := p.Receipt{Execution: d.Execution, CommandID: d.CommandID, InstanceID: instance, Admission: p.Accepted}
				rec := record{Kind: "dispatch", CommandID: d.CommandID, Execution: d.Execution, Receipt: receipt, CancelRequested: true, LastSeq: 2}
				if workdir {
					rec.Workspace = &workspace.Resource{ID: "thread", ProjectID: d.Execution.ProjectID}
				}
				if checkpoint {
					rec.ObservedResult = result
				} else {
					rec.Result, rec.Cleanup = result, stop
				}
				if err := r.journal.put(rec); err != nil {
					t.Fatal(err)
				}
			}
			if err := r.Close(); err != nil {
				t.Fatal(err)
			}
			restarted := testExecutor(t, config)
			defer restarted.Close()
			for _, workdir := range []bool{false, true} {
				commandID := fmt.Sprintf("command-workdir-%t", workdir)
				rec, exists, err := restarted.journal.get(commandID)
				if err != nil || !exists || rec.Result == nil || rec.Result.State != p.Cancelled ||
					rec.Result.Stop == nil || !rec.Result.Stop.SessionUsable {
					t.Fatal("recovery lost the native terminal", workdir, rec, err)
				}
				if released := rec.Cleanup.ConfirmsRelease(workdir); released == workdir || restarted.active[commandID] != workdir {
					t.Fatal("recovery projected the wrong capacity", workdir, rec)
				}
			}
		})
	}
}

func TestObserveRunsReturnsBothLargePersistedDeliveries(t *testing.T) {
	config := testConfig(t)
	r := testExecutor(t, config)
	defer r.Close()
	commandIDs := make([]string, 0, 2)
	results := make(map[string]*p.Result)
	for i := 0; i < 2; i++ {
		d := testDispatch(config)
		d.CommandID = fmt.Sprintf("large-command-%d", i)
		d.Execution.RunID = fmt.Sprintf("large-run-%d", i)
		d.Execution.SessionID = fmt.Sprintf("large-session-%d", i)
		result := &p.Result{Execution: d.Execution, InstanceID: fmt.Sprintf("instance-%d", i), CommandID: d.CommandID, Seq: 2, OccurredAt: time.Now().UTC(), State: p.Completed, Stop: &p.StopEvidence{Mode: p.InterruptNone, ActivityStopped: true, Root: p.ExitNotApplicable, Workload: p.ExitNotApplicable}, Delivery: &p.Delivery{WorkspaceID: fmt.Sprint(i), Repository: config.Roots[0], Cwd: config.Roots[0], BaseRevision: "base", Artifacts: []p.DeliveryArtifact{{Name: "validation.txt", MediaType: "text/plain", Data: bytes.Repeat([]byte("x"), p.MaxDeliveryBytes-512)}}}}
		rec := record{Kind: "dispatch", CommandID: d.CommandID, Execution: d.Execution, Receipt: p.Receipt{CommandID: d.CommandID, Execution: d.Execution, InstanceID: result.InstanceID, Admission: p.Accepted}, Result: result, LastSeq: 2}
		if err := r.journal.put(rec, result); err != nil {
			t.Fatal(err)
		}
		commandIDs = append(commandIDs, d.CommandID)
		results[d.CommandID] = result
	}
	observations, err := r.ObserveRuns(t.Context(), commandIDs)
	if err != nil || len(observations) != len(commandIDs) {
		t.Fatalf("expected both persisted deliveries, got %d: %v", len(observations), err)
	}
	for _, observation := range observations {
		if observation.Result == nil {
			t.Fatal("missing persisted result for", observation.Execution)
		}
		commandID := observation.Result.CommandID
		if !reflect.DeepEqual(observation.Result, results[commandID]) {
			t.Fatalf("persisted delivery for %s was altered, duplicated or truncated", commandID)
		}
		delete(results, commandID)
	}
}

func TestDeliveryRetainsDiffWithinContentBudget(t *testing.T) {
	config := testConfig(t)
	gitFixture(t, config.Roots[0])
	r, _ := deliveryRuntime(t, config)
	d := testDispatch(config)
	d.Workspace = &p.WorkspaceRequest{ID: "task"}
	if err := r.Handle(t.Context(), &d); err != nil {
		t.Fatal(err)
	}
	started := waitRecord(t, r, func(rec record) bool { return rec.Started })
	content := strings.Repeat("<", 768<<10)
	if err := os.WriteFile(filepath.Join(started.Workspace.Cwd, "main.txt"), []byte(content+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	r.mu.Lock()
	session := r.sessions[d.Execution.SessionID].Session.(*fake.Session)
	r.mu.Unlock()
	if err := session.Complete(d.Execution.ActivityID, "result"); err != nil {
		t.Fatal(err)
	}
	ended := waitRecord(t, r, func(rec record) bool { return rec.Result != nil })
	delivery := ended.Result.Delivery
	if delivery == nil || !strings.Contains(delivery.Diff, "+"+content) || delivery.Diagnostic != "" {
		t.Fatal("delivery lost a diff within the content budget")
	}
}

type cleanupUnknownDriver struct{ *fake.Driver }

func (d *cleanupUnknownDriver) Create(ctx context.Context, o engine.OpenOptions) (engine.Session, error) {
	s, err := d.Driver.Create(ctx, o)
	if err != nil {
		return nil, err
	}
	return &cleanupUnknownSession{Session: s.(*fake.Session)}, nil
}

type cleanupUnknownSession struct{ *fake.Session }

func (s *cleanupUnknownSession) Close(ctx context.Context) (p.StopEvidence, error) {
	s.Session.Close(ctx)
	return p.StopEvidence{Mode: p.InterruptProcess, ActivityStopped: true, Root: p.ExitUnproven, Workload: p.ExitUnproven}, fmt.Errorf("fixture cleanup unproven")
}

func TestUnprovenCleanupKeepsTerminalFactAndBlocksWorkspaceReuse(t *testing.T) {
	for _, cancelled := range []bool{false, true} {
		t.Run(fmt.Sprint(cancelled), func(t *testing.T) {
			config := testConfig(t)
			gitFixture(t, config.Roots[0])
			driver := &cleanupUnknownDriver{Driver: fake.New()}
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
			d.Workspace = &p.WorkspaceRequest{ID: "task"}
			if err := r.Handle(context.Background(), &d); err != nil {
				t.Fatal(err)
			}
			started := waitRecord(t, r, func(rec record) bool { return rec.Started })
			if err := os.WriteFile(filepath.Join(started.Workspace.Cwd, "main.txt"), []byte("do not sample while close is uncertain"), 0600); err != nil {
				t.Fatal(err)
			}
			r.mu.Lock()
			session := r.sessions[d.Execution.SessionID].Session.(*cleanupUnknownSession)
			r.mu.Unlock()
			if cancelled {
				_, err = session.Interrupt(context.Background(), d.Execution.ActivityID)
			} else {
				err = session.Complete(d.Execution.ActivityID, "result")
			}
			if err != nil {
				t.Fatal(err)
			}
			ended := waitRecord(t, r, func(rec record) bool { return rec.Result != nil && rec.Cleanup != nil })
			if ended.Result.Delivery == nil || !strings.Contains(ended.Result.Delivery.Diagnostic, "未采集交付快照") ||
				ended.Result.Delivery.Diff != "" || len(ended.Result.Delivery.Artifacts) != 0 || ended.Cleanup.ConfirmsRelease(true) {
				t.Fatal("unproven cleanup produced a complete snapshot", ended)
			}
			if cancelled && ended.Result.State != p.Cancelled || !cancelled && ended.Result.State != p.Completed {
				t.Fatal("cleanup replaced the observed terminal fact", ended.Result)
			}
			if cancelled {
				if ended.Result.Stop == nil || !ended.Result.Stop.ConfirmsStop() || ended.Result.Stop.ConfirmsRelease(true) {
					t.Fatal("the original turn stop was lost or treated as a closed instance", ended.Result)
				}
				stop := p.Cancel{CommandID: "verify-closed", Execution: d.Execution, InstanceID: started.Receipt.InstanceID, Reason: "verify the workspace is released"}
				if err := r.Handle(t.Context(), &stop); err != nil {
					t.Fatal(err)
				}
				cancelReply := waitCommand(t, r, stop.CommandID, func(rec record) bool { return rec.Receipt.Admission == p.Unknown })
				if cancelReply.Receipt.Stop.ConfirmsRelease(true) || cancelReply.Receipt.Phase != p.PhaseStop {
					t.Fatal("late cancellation promoted a turn proof to an instance release", cancelReply)
				}
			}
			next := d
			next.CommandID = "blocked"
			next.Execution.SessionID = "next"
			next.Execution.ActivityID = "next"
			next.Execution.RunID = "next"
			if err := r.Handle(context.Background(), &next); err != nil {
				t.Fatal(err)
			}
			rejected := waitCommand(t, r, next.CommandID, func(rec record) bool { return rec.Receipt.Admission == p.Rejected })
			if rejected.Receipt.Failure.Code != "workspace_busy" {
				t.Fatal("unproven task workspace reused", rejected.Receipt)
			}
		})
	}
}

func gitFixture(t *testing.T, path string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(path, "main.txt"), []byte("original\n"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"init", "-q"}, {"add", "main.txt"}, {"-c", "user.name=Amadeus Test", "-c", "user.email=amadeus-test@example.invalid", "commit", "-qm", "Initial delivery fixture"}} {
		executable := os.Getenv("AMADEUS_GIT_BIN")
		if executable == "" {
			executable = "git"
		}
		command := exec.Command(executable, append([]string{"-C", path}, args...)...)
		if output, err := command.CombinedOutput(); err != nil {
			t.Fatalf("git: %v: %s", err, output)
		}
	}
}

func TestDeliveryWorktreeAndSnapshotsSurviveRestartAndRework(t *testing.T) {
	config := testConfig(t)
	gitFixture(t, config.Roots[0])
	r, driver := deliveryRuntime(t, config)
	d := testDispatch(config)
	d.Workspace = &p.WorkspaceRequest{ID: "task"}
	if err := r.Handle(context.Background(), &d); err != nil {
		t.Fatal(err)
	}
	started := waitRecord(t, r, func(rec record) bool { return rec.Started })
	if started.Workspace == nil || !started.Workspace.Ready || started.Workspace.Cwd == config.Roots[0] {
		t.Fatalf("no independent workspace: %+v", started)
	}
	resource := *started.Workspace
	output, err := workspace.OutputDir(resource, d.Execution.RunID)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(resource.Cwd, "main.txt"), []byte("first attempt\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(output, "validation.txt"), []byte("verified first attempt"), 0600); err != nil {
		t.Fatal(err)
	}
	r.mu.Lock()
	session := r.sessions[d.Execution.SessionID].Session.(*fake.Session)
	r.mu.Unlock()
	if err := session.Complete(d.Execution.ActivityID, `{"state":"done","summary":"first attempt"}`); err != nil {
		t.Fatal(err)
	}
	first := waitRecord(t, r, func(rec record) bool { return rec.Result != nil && rec.Cleanup != nil })
	if first.Result.Delivery == nil || first.Result.Delivery.Diagnostic != "" || !strings.Contains(first.Result.Delivery.Diff, "+first attempt") || first.Result.Output != `{"state":"done","summary":"first attempt"}` {
		t.Fatalf("bad delivery: %+v", first.Result)
	}
	if driver.History(first.Result.Handle.NativeID)[0] != d.Input {
		t.Fatal("workspace setup changed the frozen engine input")
	}
	if err := r.Handle(context.Background(), &d); err != nil {
		t.Fatal(err)
	}
	if len(driver.History(first.Result.Handle.NativeID)) != 2 {
		t.Fatal("duplicate delivery reran worker")
	}
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	r, _ = deliveryRuntime(t, config)
	defer r.Close()
	next := d
	next.CommandID = "second-command"
	next.Execution.RunID = "second-run"
	next.Execution.SessionID = "second-session"
	next.Execution.ActivityID = "second-activity"
	if err := r.Handle(context.Background(), &next); err != nil {
		t.Fatal(err)
	}
	secondStarted := waitCommand(t, r, next.CommandID, func(rec record) bool { return rec.Started })
	if secondStarted.Workspace.Cwd != resource.Cwd || secondStarted.Workspace.BaseRevision != resource.BaseRevision {
		t.Fatal("rework changed workspace or base")
	}
	previous, err := os.ReadFile(filepath.Join(resource.Cwd, "main.txt"))
	if err != nil || string(previous) != "first attempt\n" {
		t.Fatal("rework lost prior files", err)
	}
	if err := os.WriteFile(filepath.Join(resource.Cwd, "main.txt"), []byte("second attempt\n"), 0600); err != nil {
		t.Fatal(err)
	}
	r.mu.Lock()
	session = r.sessions[next.Execution.SessionID].Session.(*fake.Session)
	r.mu.Unlock()
	if err := session.Complete(next.Execution.ActivityID, "second result"); err != nil {
		t.Fatal(err)
	}
	second := waitCommand(t, r, next.CommandID, func(rec record) bool { return rec.Result != nil && rec.Cleanup != nil })
	if !strings.Contains(second.Result.Delivery.Diff, "+second attempt") {
		t.Fatal("rework missing diff")
	}
	r.mu.Lock()
	saved, _, err := r.journal.get(d.CommandID)
	r.mu.Unlock()
	if err != nil || !strings.Contains(saved.Result.Delivery.Diff, "+first attempt") || string(saved.Result.Delivery.Artifacts[0].Data) != "verified first attempt" {
		t.Fatal("prior delivery changed", err)
	}
	source, err := os.ReadFile(filepath.Join(config.Roots[0], "main.txt"))
	if err != nil || string(source) != "original\n" {
		t.Fatal("task modified source checkout", err)
	}
}
