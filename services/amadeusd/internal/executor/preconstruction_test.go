package executor

import (
	"context"
	"errors"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/fake"
)

type preconstructionDriver struct {
	*fake.Scripted
	creates      atomic.Int32
	failure      string
	unavailable  atomic.Bool
	probeFailure atomic.Pointer[error]
	probeEntered chan struct{}
	probeRelease chan struct{}
}

func (d *preconstructionDriver) Probe(ctx context.Context, config p.SessionConfig) (engine.Probe, error) {
	if d.probeEntered != nil {
		select {
		case d.probeEntered <- struct{}{}:
		default:
		}
		select {
		case <-ctx.Done():
			return engine.Probe{}, ctx.Err()
		case <-d.probeRelease:
		}
	}
	if failure := d.probeFailure.Load(); failure != nil {
		return engine.Probe{}, *failure
	}
	probe, err := d.Scripted.Probe(ctx, config)
	if d.unavailable.Load() {
		probe.Available, probe.Diagnostic = false, "controlled preconstruction probe failure"
	}
	return probe, err
}

func (d *preconstructionDriver) Create(ctx context.Context, options engine.OpenOptions) (engine.Session, error) {
	d.creates.Add(1)
	if d.failure == "unknown_without_identity" {
		return nil, engine.ErrUncertain
	}
	session, err := d.Scripted.Create(ctx, options)
	if err != nil || d.failure == "" {
		return session, err
	}
	proof, closeErr := session.Close(ctx)
	if d.failure == "failed_without_identity" {
		return nil, engine.FailedOpen(errors.Join(errors.New("factory lost native identity after creation"), closeErr), engine.SessionInfo{}, p.StopEvidence{Mode: p.InterruptNone, ActivityStopped: true, Root: p.ExitNotApplicable, Workload: p.ExitNotApplicable})
	}
	if d.failure == "unknown_with_history" {
		proof.Root, proof.Workload = p.ExitUnproven, p.ExitUnproven
	}
	return nil, engine.FailedOpen(errors.Join(errors.New("factory failed after native creation"), closeErr), session.Info(), proof)
}

func preconstructionRuntime(t *testing.T, config executorFixtureConfig, driver *preconstructionDriver) *executorFixture {
	t.Helper()
	registry := &engine.Registry{}
	if err := registry.Register(driver); err != nil {
		t.Fatal(err)
	}
	r, err := newExecutorFixture(config, registry, []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: driver.Definition().Capabilities}})
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func nextPreconstructionDispatch(original p.Dispatch, commandID string) p.Dispatch {
	next := original
	next.CommandID, next.Execution.RunID, next.Execution.ActivityID = commandID, commandID+"-run", commandID+"-activity"
	return next
}

func requirePreconstructionRefusal(t *testing.T, r *executorFixture, commandID, code string) record {
	t.Helper()
	rec := waitCommand(t, r, commandID, func(rec record) bool { return rec.Receipt.Admission == p.Rejected || rec.Started })
	if rec.Receipt.Admission != p.Rejected || rec.Receipt.Failure == nil || rec.Receipt.Failure.Code != code || rec.Started || rec.Handle != nil || rec.Receipt.Handle != nil || rec.Receipt.InstanceID != "" || rec.Result != nil || rec.ObservedResult != nil {
		t.Fatalf("expected a definite %s refusal without a created runtime: %+v", code, rec)
	}
	return rec
}

func requireFirstNativeStart(t *testing.T, r *executorFixture, driver *preconstructionDriver, dispatch p.Dispatch, wantFactories int32) record {
	t.Helper()
	if err := r.Handle(context.Background(), &dispatch); err != nil {
		t.Fatal(err)
	}
	rec := waitCommand(t, r, dispatch.CommandID, func(rec record) bool { return rec.Started || rec.Receipt.Admission == p.Rejected })
	if !rec.Started || rec.Handle == nil || rec.Handle.NativeID == "" || rec.Receipt.InstanceID == "" || driver.creates.Load() != wantFactories {
		t.Fatalf("original logical session did not start its first native runtime: %+v, factory calls=%d, failure=%+v", rec, driver.creates.Load(), rec.Receipt.Failure)
	}
	if history := driver.History(rec.Handle.NativeID); len(history) != 1 || history[0] != dispatch.Input {
		t.Fatalf("native input was not submitted exactly once: %v", history)
	}
	return rec
}

func failPreconstructionToolEnvironment(r *executorFixture) func() {
	r.mu.Lock()
	originalDirectory := r.postGateway.directory
	r.postGateway.directory = filepath.Join(originalDirectory, "missing-scope-directory")
	r.mu.Unlock()
	return func() {
		r.mu.Lock()
		r.postGateway.directory = originalDirectory
		r.mu.Unlock()
	}
}

func TestPreconstructionCapacityRefusalDoesNotPreventFirstNativeStart(t *testing.T) {
	config := testConfig(t)
	config.MaxConcurrent = 1
	driver := &preconstructionDriver{Scripted: fake.NewScripted()}
	r := preconstructionRuntime(t, config, driver)
	defer r.Close()
	holding := nextPreconstructionDispatch(testDispatch(config), "holding")
	holding.Execution.SessionID = "holding-session"
	holding.Config.Model = "test/wait"
	if err := r.Handle(context.Background(), &holding); err != nil {
		t.Fatal(err)
	}
	started := waitCommand(t, r, holding.CommandID, func(rec record) bool { return rec.Started })
	original := testDispatch(config)
	if err := r.Handle(context.Background(), &original); err != nil {
		t.Fatal(err)
	}
	requirePreconstructionRefusal(t, r, original.CommandID, "capacity")
	if driver.creates.Load() != 1 {
		t.Fatal("capacity refusal called the factory", driver.creates.Load())
	}
	stop := p.Cancel{CommandID: "stop-holding", Execution: holding.Execution, InstanceID: started.Receipt.InstanceID, Reason: "free capacity"}
	if err := r.Handle(context.Background(), &stop); err != nil {
		t.Fatal(err)
	}
	waitCommand(t, r, stop.CommandID, func(rec record) bool { return rec.Receipt.Stop != nil && rec.Receipt.Stop.ConfirmsStop() })
	requireFirstNativeStart(t, r, driver, nextPreconstructionDispatch(original, "retry-capacity"), 2)
}

func TestPreconstructionPolicyRefusalDoesNotPreventFirstNativeStart(t *testing.T) {
	config := testConfig(t)
	config.projectDirectory = ""
	driver := &preconstructionDriver{Scripted: fake.NewScripted()}
	r := preconstructionRuntime(t, config, driver)
	defer r.Close()
	original := testDispatch(config)
	if err := r.Handle(context.Background(), &original); err != nil {
		t.Fatal(err)
	}
	requirePreconstructionRefusal(t, r, original.CommandID, "local_policy")
	if driver.creates.Load() != 0 {
		t.Fatal("policy refusal called the factory", driver.creates.Load())
	}
	if err := bindFixtureProject(r, "project", config.Roots[0]); err != nil {
		t.Fatal(err)
	}
	requireFirstNativeStart(t, r, driver, nextPreconstructionDispatch(original, "retry-policy"), 1)
}

func TestPreconstructionShutdownRefusalSurvivesRestartWithoutInventingHistory(t *testing.T) {
	config := testConfig(t)
	driver := &preconstructionDriver{Scripted: fake.NewScripted()}
	r := preconstructionRuntime(t, config, driver)
	if err := r.Quiesce(); err != nil {
		t.Fatal(err)
	}
	original := testDispatch(config)
	if err := r.Handle(context.Background(), &original); err != nil {
		t.Fatal(err)
	}
	requirePreconstructionRefusal(t, r, original.CommandID, "executor_shutdown")
	if driver.creates.Load() != 0 {
		t.Fatal("shutdown refusal called the factory", driver.creates.Load())
	}
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	r = preconstructionRuntime(t, config, driver)
	defer r.Close()
	requireFirstNativeStart(t, r, driver, nextPreconstructionDispatch(original, "retry-shutdown"), 1)
}

func TestPreconstructionWorkspaceRefusalDoesNotPreventFirstNativeStart(t *testing.T) {
	config := testConfig(t)
	initUnbornGitFixture(t, config.Roots[0])
	driver := &preconstructionDriver{Scripted: fake.NewScripted()}
	r := preconstructionRuntime(t, config, driver)
	defer r.Close()
	original := testDispatch(config)
	original.Workspace = &p.WorkspaceRequest{ID: "thread"}
	if err := r.Handle(context.Background(), &original); err != nil {
		t.Fatal(err)
	}
	requirePreconstructionRefusal(t, r, original.CommandID, "workspace_unavailable")
	if driver.creates.Load() != 0 {
		t.Fatal("workspace refusal called the factory", driver.creates.Load())
	}
	gitFixture(t, config.Roots[0])
	requireFirstNativeStart(t, r, driver, nextPreconstructionDispatch(original, "retry-workspace"), 1)
}

func TestPreconstructionRetryStillRequiresNativeHistoryOrUncertaintyToBeRespected(t *testing.T) {
	for _, failure := range []string{"created_with_history", "failed_without_identity", "unknown_with_history", "unknown_without_identity"} {
		t.Run(failure, func(t *testing.T) {
			config := testConfig(t)
			driver := &preconstructionDriver{Scripted: fake.NewScripted(), failure: failure}
			r := preconstructionRuntime(t, config, driver)
			defer r.Close()
			original := testDispatch(config)
			if err := r.Handle(context.Background(), &original); err != nil {
				t.Fatal(err)
			}
			failed := waitCommand(t, r, original.CommandID, func(rec record) bool { return rec.Receipt.Failure != nil })
			if failed.Receipt.Failure.Code != "engine_open" || driver.creates.Load() != 1 {
				t.Fatal("factory failure did not preserve the original attempt", failed, driver.creates.Load())
			}
			if failed.Receipt.Admission != p.Rejected || failed.Receipt.Phase != p.PhasePrepare || failed.Receipt.SessionNotCreated {
				t.Fatal("factory failure lost history or uncertainty", failed)
			}
			knownReleased := failure == "created_with_history" || failure == "failed_without_identity"
			if failed.Receipt.Stop.ConfirmsRelease(false) != knownReleased ||
				(failure == "created_with_history" || failure == "unknown_with_history") != (failed.Handle != nil) {
				t.Fatal("factory cleanup or native identity lost its own evidence", failed)
			}
			retry := nextPreconstructionDispatch(original, "retry-uncertain")
			if err := r.Handle(context.Background(), &retry); err != nil {
				t.Fatal(err)
			}
			blocked := waitCommand(t, r, retry.CommandID, func(rec record) bool { return rec.Receipt.Admission == p.Rejected || rec.Started })
			if blocked.Started || blocked.Receipt.Failure == nil || blocked.Receipt.Failure.Code != "session_exists" || driver.creates.Load() != 1 {
				t.Fatal("retry replaced existing or uncertain native history", blocked, driver.creates.Load())
			}
		})
	}
}

func TestPreconstructionToolEnvironmentRefusalDoesNotPreventFirstNativeStart(t *testing.T) {
	config := testConfig(t)
	driver := &preconstructionDriver{Scripted: fake.NewScripted()}
	r := preconstructionRuntime(t, config, driver)
	defer r.Close()
	restore := failPreconstructionToolEnvironment(r)
	defer restore()
	original := testDispatch(config)
	if err := r.Handle(context.Background(), &original); err != nil {
		t.Fatal(err)
	}
	requirePreconstructionRefusal(t, r, original.CommandID, "tool_environment")
	if driver.creates.Load() != 0 {
		t.Fatal("tool environment failure called the factory", driver.creates.Load())
	}
	restore()
	requireFirstNativeStart(t, r, driver, nextPreconstructionDispatch(original, "retry-tool-environment"), 1)
}

func TestPreconstructionProbeFailureDoesNotPreventFirstNativeStart(t *testing.T) {
	config := testConfig(t)
	driver := &preconstructionDriver{Scripted: fake.NewScripted()}
	driver.unavailable.Store(true)
	r := preconstructionRuntime(t, config, driver)
	defer r.Close()
	original := testDispatch(config)
	if err := r.Handle(context.Background(), &original); err != nil {
		t.Fatal(err)
	}
	failed := waitCommand(t, r, original.CommandID, func(rec record) bool { return rec.Receipt.Failure != nil })
	code := failed.Receipt.Failure.Code
	if code != "engine_open" && code != "engine_not_opened" {
		t.Fatal("probe failure did not use the native-open refusal path", failed)
	}
	requirePreconstructionRefusal(t, r, original.CommandID, code)
	if driver.creates.Load() != 0 || failed.Receipt.Stop == nil || !failed.Receipt.Stop.ConfirmsStop() {
		t.Fatal("probe failure opened a runtime or lost its explicit stop proof", failed, driver.creates.Load())
	}
	driver.unavailable.Store(false)
	requireFirstNativeStart(t, r, driver, nextPreconstructionDispatch(original, "retry-probe"), 1)
	if code != "engine_not_opened" {
		t.Fatal("explicit BeforeOpen failure was not distinguished from a possibly opened factory", failed)
	}
}

func TestPreconstructionProbeErrorCanRetryWithoutLosingItsCause(t *testing.T) {
	for _, cancelDuringProbe := range []bool{false, true} {
		name := "returned_error"
		if cancelDuringProbe {
			name = "cancelled_during_probe"
		}
		t.Run(name, func(t *testing.T) {
			config := testConfig(t)
			driver := &preconstructionDriver{Scripted: fake.NewScripted()}
			cause := errors.New("controlled probe transport failure")
			if cancelDuringProbe {
				cause = context.Canceled
				driver.probeEntered = make(chan struct{}, 1)
				driver.probeRelease = make(chan struct{})
			} else {
				driver.probeFailure.Store(&cause)
			}
			r := preconstructionRuntime(t, config, driver)
			defer func() { r.Close() }()
			original := testDispatch(config)
			if err := r.Handle(context.Background(), &original); err != nil {
				t.Fatal(err)
			}
			if cancelDuringProbe {
				select {
				case <-driver.probeEntered:
				case <-time.After(4 * time.Second):
					t.Fatal("native factory probe did not start")
				}
				r.cancel()
			}
			failed := waitCommand(t, r, original.CommandID, func(rec record) bool { return rec.Receipt.Failure != nil })
			if failed.Receipt.Failure.Message != cause.Error() || failed.Started || failed.Handle != nil || driver.creates.Load() != 0 {
				t.Fatal("probe failure changed its cause or reached native construction", failed, driver.creates.Load())
			}
			if cancelDuringProbe {
				driver.probeFailure.Store(&cause)
				close(driver.probeRelease)
			}
			unexpected, openErr := r.registry.Open(context.Background(), engine.OpenOptions{SessionID: original.Execution.SessionID, Config: original.Config})
			if unexpected != nil || !errors.Is(openErr, cause) || driver.creates.Load() != 0 {
				t.Fatal("wrapping the probe error lost its cause or invoked Create", unexpected, openErr, driver.creates.Load())
			}
			var evidence *engine.OpenError
			beforeConstruction := errors.As(openErr, &evidence) && evidence.BeforeConstruction
			driver.probeFailure.Store(nil)
			if cancelDuringProbe {
				if err := r.Close(); err != nil {
					t.Fatal(err)
				}
				r = preconstructionRuntime(t, config, driver)
			}
			requireFirstNativeStart(t, r, driver, nextPreconstructionDispatch(original, "retry-probe-error"), 1)
			if !beforeConstruction || failed.Receipt.Admission != p.Rejected || failed.Receipt.Failure.Code != "engine_not_opened" {
				t.Fatal("probe error was not explicitly classified as before native construction", failed, openErr)
			}
		})
	}
}

func TestPreconstructionCancelledResolveDoesNotInventNativeHistoryAcrossRestart(t *testing.T) {
	config := testConfig(t)
	driver := &preconstructionDriver{Scripted: fake.NewScripted()}
	r := preconstructionRuntime(t, config, driver)
	r.cancel()
	original := testDispatch(config)
	if err := r.Handle(context.Background(), &original); err != nil {
		t.Fatal(err)
	}
	failed := waitCommand(t, r, original.CommandID, func(rec record) bool { return rec.Receipt.Failure != nil })
	code := failed.Receipt.Failure.Code
	if code != "engine_open" && code != "engine_not_opened" {
		t.Fatal("cancelled resolve did not report the native-open failure", failed)
	}
	requirePreconstructionRefusal(t, r, original.CommandID, code)
	if driver.creates.Load() != 0 || failed.Stage != "opening" {
		t.Fatal("cancelled resolve reached the factory or did not reach opening", failed, driver.creates.Load())
	}
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	r = preconstructionRuntime(t, config, driver)
	defer r.Close()
	requireFirstNativeStart(t, r, driver, nextPreconstructionDispatch(original, "retry-cancelled-resolve"), 1)
	if code != "engine_not_opened" {
		t.Fatal("cancelled BeforeOpen resolve was not distinguished from uncertain creation", failed)
	}
}

func TestPreconstructionToolEnvironmentRefusalCannotDiscardAResumeHandle(t *testing.T) {
	config := testConfig(t)
	driver := &preconstructionDriver{Scripted: fake.NewScripted()}
	original := testDispatch(config)
	prior, err := driver.Scripted.Create(context.Background(), engine.OpenOptions{SessionID: original.Execution.SessionID, Config: original.Config})
	if err != nil {
		t.Fatal(err)
	}
	original.Resume = prior.Info().Handle
	if _, err := prior.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	r := preconstructionRuntime(t, config, driver)
	defer r.Close()
	restore := failPreconstructionToolEnvironment(r)
	defer restore()
	if err := r.Handle(context.Background(), &original); err != nil {
		t.Fatal(err)
	}
	requirePreconstructionRefusal(t, r, original.CommandID, "tool_environment")
	restore()
	retry := nextPreconstructionDispatch(original, "retry-without-restoring-history")
	retry.Resume = nil
	if err := r.Handle(context.Background(), &retry); err != nil {
		t.Fatal(err)
	}
	blocked := waitCommand(t, r, retry.CommandID, func(rec record) bool { return rec.Started || rec.Receipt.Admission == p.Rejected })
	if blocked.Started || blocked.Receipt.Failure == nil || blocked.Receipt.Failure.Code != "session_exists" || driver.creates.Load() != 0 {
		t.Fatal("tool environment failure discarded the originally supplied native handle", blocked, driver.creates.Load())
	}
	retry = nextPreconstructionDispatch(original, "resume-preserved-history")
	if err := r.Handle(context.Background(), &retry); err != nil {
		t.Fatal(err)
	}
	resumed := waitCommand(t, r, retry.CommandID, func(rec record) bool { return rec.Started || rec.Receipt.Admission == p.Rejected })
	if !resumed.Started || resumed.Handle == nil || resumed.Handle.NativeID != original.Resume.NativeID || driver.creates.Load() != 0 {
		t.Fatal("preserved native history could not resume", resumed, driver.creates.Load())
	}
}

func TestPreconstructionRefusalDoesNotEraseAnEarlierNativeSession(t *testing.T) {
	config := testConfig(t)
	driver := &preconstructionDriver{Scripted: fake.NewScripted()}
	r := preconstructionRuntime(t, config, driver)
	t.Cleanup(func() { r.Close() })
	original := testDispatch(config)
	first := requireFirstNativeStart(t, r, driver, original, 1)
	waitCommand(t, r, original.CommandID, func(rec record) bool { return rec.Result != nil && rec.Cleanup != nil && rec.Cleanup.ConfirmsStop() })
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	config.projectDirectory = ""
	narrowed := config
	narrowed.Roots = []string{t.TempDir()}
	r = preconstructionRuntime(t, narrowed, driver)
	refused := nextPreconstructionDispatch(original, "policy-with-existing-history")
	if err := r.Handle(context.Background(), &refused); err != nil {
		t.Fatal(err)
	}
	requirePreconstructionRefusal(t, r, refused.CommandID, "local_policy")
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	r = preconstructionRuntime(t, config, driver)
	retry := nextPreconstructionDispatch(original, "retry-with-existing-history")
	if err := r.Handle(context.Background(), &retry); err != nil {
		t.Fatal(err)
	}
	blocked := waitCommand(t, r, retry.CommandID, func(rec record) bool { return rec.Receipt.Admission == p.Rejected || rec.Started })
	if blocked.Started || blocked.Receipt.Failure == nil || blocked.Receipt.Failure.Code != "session_exists" || driver.creates.Load() != 1 {
		t.Fatal("later refusal erased earlier native history", blocked, driver.creates.Load())
	}
	retry = nextPreconstructionDispatch(original, "resume-existing-history")
	retry.Resume = first.Handle
	if err := r.Handle(context.Background(), &retry); err != nil {
		t.Fatal(err)
	}
	resumed := waitCommand(t, r, retry.CommandID, func(rec record) bool { return rec.Started || rec.Receipt.Admission == p.Rejected })
	if !resumed.Started || resumed.Handle == nil || resumed.Handle.NativeID != first.Handle.NativeID || driver.creates.Load() != 1 {
		t.Fatal("original history could not resume through its real handle", resumed, driver.creates.Load())
	}
}
