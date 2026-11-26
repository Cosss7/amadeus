package executor

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/dsh"
)

func TestDshLaunchFailureRejectsWithoutHoldingCapacity(t *testing.T) {
	config := testConfig(t)
	config.MaxConcurrent = 1
	launcher := filepath.Join(config.Roots[0], "bad-dsh.exe")
	if err := os.WriteFile(launcher, []byte("not an executable"), 0700); err != nil {
		t.Fatal(err)
	}
	driver := &dsh.Driver{Options: dsh.Options{Command: []string{launcher}, Home: config.Roots[0]}}
	probe, err := driver.Probe(context.Background(), p.SessionConfig{EngineID: "dsh", Cwd: config.Roots[0]})
	if err != nil || !probe.Available {
		t.Fatalf("probe=%+v err=%v", probe, err)
	}
	registry := &engine.Registry{}
	if err := registry.Register(driver); err != nil {
		t.Fatal(err)
	}
	r, err := newExecutorFixture(config, registry, []p.EngineRegistration{{ID: "dsh", Available: probe.Available, Capabilities: probe.Capabilities}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()

	d := testDispatch(config)
	d.Config.EngineID = "dsh"
	d.Input = "ordinary work"
	if err := r.Handle(context.Background(), &d); err != nil {
		t.Fatal(err)
	}
	failed := waitRecord(t, r, func(rec record) bool { return rec.Receipt.Failure != nil })
	if failed.Receipt.Admission != p.Rejected || failed.Receipt.Failure.Code != "engine_not_opened" || failed.Receipt.Stop == nil || !failed.Receipt.Stop.ConfirmsStop() {
		t.Fatalf("known launch failure was not rejected with cleanup evidence: %+v", failed.Receipt)
	}
	r.mu.Lock()
	held, live := r.active[d.CommandID], len(r.sessions)
	r.mu.Unlock()
	if held || live != 0 {
		t.Fatalf("known launch failure retained resources: held=%v live=%d", held, live)
	}

	next := d
	next.CommandID = "next-launch"
	next.Execution.RunID = "next-run"
	next.Execution.SessionID = "next-session"
	next.Execution.ActivityID = "next-activity"
	if err := r.Handle(context.Background(), &next); err != nil {
		t.Fatal(err)
	}
	blocked := waitCommand(t, r, next.CommandID, func(rec record) bool { return rec.Receipt.Failure != nil })
	if blocked.Receipt.Failure.Code == "capacity" {
		t.Fatalf("another Thread was rejected by capacity after a known launch failure: %+v", blocked.Receipt)
	}
	if blocked.Receipt.Failure.Code != "engine_not_opened" {
		t.Fatalf("later launch failure changed classification: %+v", blocked.Receipt)
	}

	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	recovered, err := newExecutorFixture(config, registry, []p.EngineRegistration{{ID: "dsh", Available: probe.Available, Capabilities: probe.Capabilities}})
	if err != nil {
		t.Fatal(err)
	}
	defer recovered.Close()
	recovered.mu.Lock()
	_, retained := recovered.active[d.CommandID]
	recovered.mu.Unlock()
	if retained {
		t.Fatal("known launch failure remained held after executor restart")
	}
}
