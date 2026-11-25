package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/fake"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/localdb"
)

type runtimeFixtureConfig struct {
	Config
	databasePath     string
	projectDirectory string
}

type runtimeFixture struct {
	*Runtime
	database     *localdb.Database
	databasePath string
}

func newRuntimeFixture(config runtimeFixtureConfig, registry *engine.Registry, engines []p.EngineRegistration) (*runtimeFixture, error) {
	database, err := localdb.Open(config.databasePath, InitSchema)
	if err != nil {
		return nil, err
	}
	instance, err := NewWithDatabase(config.Config, registry, engines, database.DB)
	if err != nil {
		return nil, errors.Join(err, database.Close())
	}
	fixture := &runtimeFixture{Runtime: instance, database: database, databasePath: config.databasePath}
	if config.projectDirectory != "" {
		if err := bindFixtureProject(fixture, "project", config.projectDirectory); err != nil {
			return nil, errors.Join(err, fixture.Close())
		}
	}
	return fixture, nil
}

func (r *runtimeFixture) Close() error {
	return errors.Join(r.Runtime.Close(), r.database.Close())
}

func testConfig(t *testing.T) runtimeFixtureConfig {
	directory := t.TempDir()
	config := Config{NodeID: "node", Name: "local", MaxConcurrent: 2, GitBin: os.Getenv("AMADEUS_GIT_BIN"), Roots: []string{directory}}
	return runtimeFixtureConfig{Config: config, databasePath: filepath.Join(directory, "journal.db"), projectDirectory: directory}
}
func testRuntime(t *testing.T, config runtimeFixtureConfig) *runtimeFixture {
	t.Helper()
	registry := &engine.Registry{}
	driver := fake.NewScripted()
	if err := registry.Register(driver); err != nil {
		t.Fatal(err)
	}
	r, err := newRuntimeFixture(config, registry, []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: driver.Definition().Capabilities}})
	if err != nil {
		t.Fatal(err)
	}
	return r
}
func testDispatch(config runtimeFixtureConfig) p.Dispatch {
	return p.Dispatch{CommandID: "command", Execution: p.Execution{ProjectID: "project", RunID: "run", AgentID: "agent", NodeID: config.NodeID, SessionID: "session", ActivityID: "activity"}, Config: p.SessionConfig{EngineID: "fake", Cwd: config.Roots[0]}, Input: "[AMADEUS:REPORT]"}
}
func waitRecord(t *testing.T, r *runtimeFixture, predicate func(record) bool) record {
	return waitCommand(t, r, "command", predicate)
}
func waitCommand(t *testing.T, r *runtimeFixture, commandID string, predicate func(record) bool) record {
	t.Helper()
	deadline := time.Now().Add(4 * time.Second)
	for {
		r.mu.Lock()
		rec, exists, err := r.journal.get(commandID)
		r.mu.Unlock()
		if err != nil {
			t.Fatal(err)
		}
		if exists && predicate(rec) {
			return rec
		}
		if time.Now().After(deadline) {
			t.Fatalf("execution did not reach expected state: %+v", rec)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestTurnCancellationKeepsSessionAndLateCancelCannotStopNextActivity(t *testing.T) {
	config := testConfig(t)
	r := testRuntime(t, config)
	defer r.Close()
	d := testDispatch(config)
	d.Config.Options = map[string]json.RawMessage{"delayMs": json.RawMessage(`-1`)}
	if err := r.Handle(context.Background(), &d); err != nil {
		t.Fatal(err)
	}
	started := waitRecord(t, r, func(rec record) bool { return rec.Started })
	command := p.Cancel{CommandID: "cancel", Execution: d.Execution, InstanceID: started.Receipt.InstanceID, Reason: "stop current turn"}
	if err := r.Handle(context.Background(), &command); err != nil {
		t.Fatal(err)
	}
	ended := waitRecord(t, r, func(rec record) bool { return rec.Result != nil })
	if ended.Result.State != p.Cancelled || !ended.Result.Stop.SessionUsable {
		t.Fatal(ended)
	}
	waitCommand(t, r, "cancel", func(rec record) bool { return rec.Receipt.Admission == p.Accepted })
	next := d
	next.CommandID, next.Input, next.Resume = "next", "new activity", started.Handle
	next.Execution.RunID = "next-run"
	next.Execution.ActivityID = "next-activity"
	if err := r.Handle(context.Background(), &next); err != nil {
		t.Fatal(err)
	}
	waitCommand(t, r, "next", func(rec record) bool { return rec.Started })
	if err := r.Handle(context.Background(), &command); err != nil {
		t.Fatal(err)
	}
	r.mu.Lock()
	current, _, err := r.journal.get("next")
	session := r.sessions[next.Execution.SessionID]
	r.mu.Unlock()
	if err != nil || current.Result != nil {
		t.Fatal("late cancel terminated new activity", current, err)
	}
	if session.Info().InstanceID != started.Receipt.InstanceID {
		t.Fatal("turn cancellation replaced the runtime")
	}
	if err := session.Session.(interface{ Complete(string, string) error }).Complete(next.Execution.ActivityID, "next result"); err != nil {
		t.Fatal(err)
	}
	completed := waitCommand(t, r, "next", func(rec record) bool { return rec.Result != nil })
	if completed.Result.State != p.Completed || completed.Result.Seq <= ended.Result.Seq {
		t.Fatal(completed)
	}
}

type blockingDriver struct {
	*fake.Driver
	opened  chan struct{}
	release chan struct{}
	created chan engine.Session
}

func (d *blockingDriver) Create(ctx context.Context, o engine.OpenOptions) (engine.Session, error) {
	close(d.opened)
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-d.release:
	}
	session, err := d.Driver.Create(ctx, o)
	if err == nil {
		d.created <- session
	}
	return session, err
}
func TestCancellationDuringOpenNeverSubmitsInput(t *testing.T) {
	config := testConfig(t)
	driver := &blockingDriver{Driver: fake.New(), opened: make(chan struct{}), release: make(chan struct{}), created: make(chan engine.Session, 1)}
	registry := &engine.Registry{}
	if err := registry.Register(driver); err != nil {
		t.Fatal(err)
	}
	r, err := newRuntimeFixture(config, registry, []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: driver.Definition().Capabilities}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	d := testDispatch(config)
	if err := r.Handle(context.Background(), &d); err != nil {
		t.Fatal(err)
	}
	<-driver.opened
	command := p.Cancel{CommandID: "cancel", Execution: d.Execution, Reason: "cancel before submit"}
	if err := r.Handle(context.Background(), &command); err != nil {
		t.Fatal(err)
	}
	close(driver.release)
	session := <-driver.created
	ended := waitRecord(t, r, func(rec record) bool { return rec.Result != nil })
	if ended.Result.State != p.Cancelled || ended.Result.SessionNotCreated || ended.Started || len(driver.History(session.Info().Handle.NativeID)) != 0 {
		t.Fatal("opening cancellation submitted an input", ended)
	}
	if ended.Result.Handle == nil || ended.Result.Handle.NativeID != session.Info().Handle.NativeID || ended.Result.Stop.Mode != p.InterruptProcess {
		t.Fatal("opening cancellation lost the confirmed native identity or close evidence", ended)
	}
}

type uncertainDriver struct{ *fake.Driver }

func (d *uncertainDriver) Create(ctx context.Context, o engine.OpenOptions) (engine.Session, error) {
	s, err := d.Driver.Create(ctx, o)
	if err != nil {
		return nil, err
	}
	return &uncertainSession{Session: s.(*fake.Session)}, nil
}

type uncertainSession struct{ *fake.Session }

func (s *uncertainSession) Interrupt(context.Context, string) (p.StopEvidence, error) {
	return p.StopEvidence{Mode: p.InterruptTurn, Requested: true, Root: p.ExitNotApplicable, Workload: p.ExitUnproven, SessionUsable: true}, fmt.Errorf("tool workload exit is unproven")
}
func TestUnprovenStopRemainsUnknownInsteadOfSynthesizingCancellation(t *testing.T) {
	config := testConfig(t)
	driver := &uncertainDriver{fake.New()}
	registry := &engine.Registry{}
	if err := registry.Register(driver); err != nil {
		t.Fatal(err)
	}
	r, err := newRuntimeFixture(config, registry, []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: driver.Definition().Capabilities}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	d := testDispatch(config)
	if err := r.Handle(context.Background(), &d); err != nil {
		t.Fatal(err)
	}
	waitRecord(t, r, func(rec record) bool { return rec.Started })
	command := p.Cancel{CommandID: "cancel", Execution: d.Execution, Reason: "stop"}
	if err := r.Handle(context.Background(), &command); err != nil {
		t.Fatal(err)
	}
	unknown := waitCommand(t, r, "cancel", func(rec record) bool { return rec.Receipt.Admission == p.Unknown })
	r.mu.Lock()
	target, _, err := r.journal.get(d.CommandID)
	r.mu.Unlock()
	if err != nil || target.Result != nil || unknown.Receipt.Stop == nil || unknown.Receipt.Stop.ConfirmsStop() {
		t.Fatal("unproven stop became a terminal result", target, unknown, err)
	}
}

func TestDurableReplayAndRequestContextDoNotRepeatExecution(t *testing.T) {
	config := testConfig(t)
	r := testRuntime(t, config)
	d := testDispatch(config)
	ctx, cancel := context.WithCancel(context.Background())
	if err := r.Handle(ctx, &d); err != nil {
		t.Fatal(err)
	}
	cancel()
	rec := waitRecord(t, r, func(r record) bool { return r.Result != nil })
	if rec.Result.State != p.Completed {
		t.Fatal(rec)
	}
	if err := r.Handle(context.Background(), &d); err != nil {
		t.Fatal(err)
	}
	pending, err := r.journal.pending()
	if err != nil || len(pending) < 2 {
		t.Fatal("expected durable receipts and terminal notification", pending, err)
	}
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	r = testRuntime(t, config)
	defer r.Close()
	if err := r.Handle(context.Background(), &d); err != nil {
		t.Fatal(err)
	}
	stored, _, err := r.journal.get(d.CommandID)
	if err != nil || stored.Result == nil || stored.Result.InstanceID != rec.Result.InstanceID {
		t.Fatal("replay created another execution", stored, err)
	}
	d.Input = "different work"
	if err := r.Handle(context.Background(), &d); err == nil {
		t.Fatal("accepted command identity conflict")
	}
	frames, err := r.journal.pending()
	if err != nil {
		t.Fatal(err)
	}
	if len(frames) < len(pending) || !reflect.DeepEqual(frames[:len(pending)], pending) {
		t.Fatal("restart lost or changed unconsumed facts", pending, frames)
	}
	notices := 0
	for _, frame := range frames {
		if notice, ok := frame.Message.(*p.LocalResultReady); ok && notice.CommandID == d.CommandID {
			notices++
		}
	}
	if notices != 1 {
		t.Fatal("expected one durable terminal notification", frames)
	}
}
func TestRestartBeforeEngineOpenConfirmsNoInputAndReleasesReservation(t *testing.T) {
	config := testConfig(t)
	r := testRuntime(t, config)
	d := testDispatch(config)
	encoded, _ := p.Encode("command", d)
	receipt := p.Receipt{CommandID: d.CommandID, Execution: d.Execution, NodeAdmitted: true, Admission: p.Admitted}
	if err := r.journal.put(record{Kind: "dispatch", Stage: "admitted", CommandID: d.CommandID, Execution: d.Execution, Fingerprint: string(encoded), Receipt: receipt}, receipt); err != nil {
		t.Fatal(err)
	}
	r.Close()
	r = testRuntime(t, config)
	defer r.Close()
	if err := r.Handle(context.Background(), &d); err != nil {
		t.Fatal(err)
	}
	rec, _, err := r.journal.get(d.CommandID)
	if err != nil || rec.Receipt.Admission != p.Rejected || !rec.Receipt.SessionNotCreated || !rec.Receipt.Retryable || !rec.Receipt.Stop.ConfirmsRelease(true) || rec.Result != nil {
		t.Fatal("restart lost evidence that construction never started", rec, err)
	}
	if len(r.sessions) != 0 || len(r.active) != 0 {
		t.Fatal("original command ran again or kept a reservation")
	}
}
func TestLocalPolicyRequiresAuthorizedProjectRepositoryAndEngine(t *testing.T) {
	for _, kind := range []string{"node", "project", "sibling repository", "outside roots", "engine"} {
		t.Run(kind, func(t *testing.T) {
			config := testConfig(t)
			d := testDispatch(config)
			switch kind {
			case "node":
				d.Execution.NodeID = "other-node"
			case "project":
				d.Execution.ProjectID = "not-granted"
			case "sibling repository":
				for _, name := range []string{"project", "sibling"} {
					if err := os.Mkdir(filepath.Join(config.Roots[0], name), 0700); err != nil {
						t.Fatal(err)
					}
				}
				config.projectDirectory = filepath.Join(config.Roots[0], "project")
				d.Config.Cwd = filepath.Join(config.Roots[0], "sibling")
			case "engine":
				d.Config.EngineID = "not-registered"
			}
			r := testRuntime(t, config)
			defer r.Close()
			if kind == "outside roots" {
				if err := r.UpdateAuthorization([]string{t.TempDir()}); err != nil {
					t.Fatal(err)
				}
			}
			if err := r.Handle(context.Background(), &d); err != nil {
				t.Fatal(err)
			}
			rec := waitRecord(t, r, func(r record) bool { return r.Receipt.Admission == p.Rejected })
			if rec.Receipt.Failure.Code != "local_policy" || len(r.sessions) != 0 {
				t.Fatal(rec)
			}
		})
	}
}

func TestProjectAuthorizationAllowsIndependentRegisteredAgents(t *testing.T) {
	config := testConfig(t)
	r := testRuntime(t, config)
	defer r.Close()
	for _, agentID := range []string{"registered-dsh", "registered-helper"} {
		d := testDispatch(config)
		d.CommandID = agentID
		d.Execution.AgentID = agentID
		d.Execution.SessionID = "session-" + agentID
		d.Execution.ActivityID = "activity-" + agentID
		d.Execution.RunID = "run-" + agentID
		if err := r.Handle(context.Background(), &d); err != nil {
			t.Fatal(err)
		}
		completed := waitCommand(t, r, d.CommandID, func(rec record) bool { return rec.Result != nil })
		if completed.Result.State != p.Completed || completed.Receipt.Admission != p.Accepted {
			t.Fatal("registered Agent identity was treated as a local authorization grant", completed)
		}
	}
}
func TestPendingResultIsReplayedAfterRestart(t *testing.T) {
	config := testConfig(t)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()

	receiveResult := func(initial bool) p.Frame {
		t.Helper()
		r := testRuntime(t, config)
		scheduler, executor := p.NewLocalLink()
		done := make(chan error, 1)
		go func() { done <- r.RunLocal(ctx, executor) }()
		defer func() {
			scheduler.Close()
			if err := <-done; !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrClosedPipe) {
				t.Error("runtime link did not close", err)
			}
			if err := r.Close(); err != nil {
				t.Error("close runtime", err)
			}
		}()

		read := func() p.Frame {
			t.Helper()
			frame, err := scheduler.Read(ctx)
			if err != nil {
				t.Fatal(err)
			}
			return frame
		}
		write := func(id string, message p.Message) {
			t.Helper()
			frame, err := p.NewFrame(id, message)
			if err != nil {
				t.Fatal(err)
			}
			if err := scheduler.Write(ctx, frame); err != nil {
				t.Fatal(err)
			}
		}

		if registration, ok := read().Message.(*p.Register); !ok || registration.NodeID != config.NodeID {
			t.Fatal("missing local runtime registration", registration)
		}
		if initial {
			write("dispatch", testDispatch(config))
		}
		for {
			frame := read()
			switch notice := frame.Message.(type) {
			case *p.LocalResultReady:
				if notice.CommandID != testDispatch(config).CommandID {
					t.Fatalf("result notice belongs to %q", notice.CommandID)
				}
				return frame
			}
		}
	}

	first, second := receiveResult(true), receiveResult(false)
	if first.ID != second.ID {
		t.Fatal("result identity changed on restart", first, second)
	}
}
