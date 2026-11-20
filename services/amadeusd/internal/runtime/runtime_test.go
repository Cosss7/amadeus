package runtime

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/fake"
	"github.com/coder/websocket"
)

func testConfig(t *testing.T) Config {
	directory := t.TempDir()
	return Config{NodeID: "node", Name: "local", Database: filepath.Join(directory, "journal.db"), MaxConcurrent: 2, GitBin: os.Getenv("AMADEUS_GIT_BIN"), Roots: []string{directory}, Projects: []p.ProjectAuthorization{{ID: "project", Repository: directory}}}
}
func testRuntime(t *testing.T, config Config) *Runtime {
	t.Helper()
	registry := &engine.Registry{}
	driver := fake.NewScripted()
	if err := registry.Register(driver); err != nil {
		t.Fatal(err)
	}
	r, err := New(config, registry, []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: driver.Definition().Capabilities}})
	if err != nil {
		t.Fatal(err)
	}
	return r
}
func testDispatch(config Config) p.Dispatch {
	return p.Dispatch{CommandID: "command", Execution: p.Execution{ProjectID: "project", RunID: "run", AgentID: "agent", NodeID: config.NodeID, SessionID: "session", ActivityID: "activity"}, Config: p.SessionConfig{EngineID: "fake", Cwd: config.Roots[0]}, Input: "[AMADEUS:REPORT]"}
}
func waitRecord(t *testing.T, r *Runtime, predicate func(record) bool) record {
	return waitCommand(t, r, "command", predicate)
}
func waitCommand(t *testing.T, r *Runtime, commandID string, predicate func(record) bool) record {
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
	next := p.Input{CommandID: "next", Execution: d.Execution, InstanceID: started.Receipt.InstanceID, Text: "new activity"}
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
	if err := session.(interface{ Complete(string, string) error }).Complete(next.Execution.ActivityID, "next result"); err != nil {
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
	r, err := New(config, registry, []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: driver.Definition().Capabilities}})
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
	r, err := New(config, registry, []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: driver.Definition().Capabilities}})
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
	for _, data := range frames {
		frame, err := p.Decode(data)
		if err != nil {
			t.Fatal(err)
		}
		if err := r.Handle(context.Background(), &p.Ack{NodeID: config.NodeID, MessageID: frame.ID}); err != nil {
			t.Fatal(err)
		}
	}
	if frames, err := r.journal.pending(); err != nil || len(frames) != 0 {
		t.Fatal(frames, err)
	}
}
func TestInterruptedAdmissionBecomesUnknownInsteadOfBeingExecuted(t *testing.T) {
	config := testConfig(t)
	r := testRuntime(t, config)
	d := testDispatch(config)
	encoded, _ := p.Encode("command", d)
	receipt := p.Receipt{CommandID: d.CommandID, Execution: d.Execution, Admission: p.Admitted}
	if err := r.journal.put(record{CommandID: d.CommandID, Execution: d.Execution, Fingerprint: string(encoded), Receipt: receipt}, receipt); err != nil {
		t.Fatal(err)
	}
	r.Close()
	r = testRuntime(t, config)
	defer r.Close()
	if err := r.Handle(context.Background(), &d); err != nil {
		t.Fatal(err)
	}
	rec, _, err := r.journal.get(d.CommandID)
	if err != nil || rec.Receipt.Admission != p.Unknown || rec.Result != nil {
		t.Fatal("restart fabricated an outcome", rec, err)
	}
	if len(r.sessions) != 0 {
		t.Fatal("uncertain command executed again")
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
				config.Projects[0].Repository = filepath.Join(config.Roots[0], "project")
				d.Config.Cwd = filepath.Join(config.Roots[0], "sibling")
			case "outside roots":
				config.Roots = []string{t.TempDir()}
			case "engine":
				d.Config.EngineID = "not-registered"
			}
			r := testRuntime(t, config)
			defer r.Close()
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
func TestUnacknowledgedResultIsReplayedAfterDisconnect(t *testing.T) {
	config := testConfig(t)
	var connections atomic.Int32
	resultIDs := make(chan string, 4)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		if request.Header.Get("Authorization") != "Bearer secret" {
			http.Error(w, "unauthorized", 401)
			return
		}
		conn, err := websocket.Accept(w, request, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()
		generation := connections.Add(1)
		_, data, err := conn.Read(request.Context())
		if err != nil {
			return
		}
		frame, err := p.Decode(data)
		if err != nil {
			return
		}
		if _, ok := frame.Message.(*p.Register); !ok {
			return
		}
		if generation == 1 {
			dispatch := testDispatch(config)
			data, _ = p.Encode("dispatch", dispatch)
			if conn.Write(request.Context(), websocket.MessageText, data) != nil {
				return
			}
		}
		for {
			_, data, err = conn.Read(request.Context())
			if err != nil {
				return
			}
			frame, err = p.Decode(data)
			if err != nil {
				return
			}
			if _, ok := frame.Message.(*p.Result); ok {
				resultIDs <- frame.ID
				if generation == 1 {
					return
				}
			}
			if _, ok := frame.Message.(*p.Heartbeat); ok {
				continue
			}
			ack, _ := p.Encode("ack", p.Ack{NodeID: config.NodeID, MessageID: frame.ID})
			if conn.Write(request.Context(), websocket.MessageText, ack) != nil {
				return
			}
		}
	}))
	defer server.Close()
	config.URL = "ws" + strings.TrimPrefix(server.URL, "http")
	config.Token = "secret"
	r := testRuntime(t, config)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- r.Run(ctx) }()
	defer func() { cancel(); <-done; r.Close() }()
	var first, second string
	select {
	case first = <-resultIDs:
	case <-time.After(5 * time.Second):
		t.Fatal("missing first result")
	}
	select {
	case second = <-resultIDs:
	case <-time.After(5 * time.Second):
		t.Fatal("missing replay")
	}
	if first != second || connections.Load() < 2 {
		t.Fatal("result identity changed on reconnect", first, second)
	}
}
