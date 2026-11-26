package executor

import (
	"context"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/fake"
)

func TestObserveRunsPreservesEarlyNativeHandleAcrossRestart(t *testing.T) {
	config := testConfig(t)
	driver := &heldSubmitDriver{Driver: fake.New(), submitting: make(chan struct{}), release: make(chan struct{})}
	registry := &engine.Registry{}
	if err := registry.Register(driver); err != nil {
		t.Fatal(err)
	}
	r, err := newExecutorFixture(config, registry, []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: driver.Definition().Capabilities}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.Close() })
	d := testDispatch(config)
	if err := r.Handle(context.Background(), &d); err != nil {
		t.Fatal(err)
	}
	select {
	case <-driver.submitting:
	case <-time.After(4 * time.Second):
		t.Fatal("engine did not reach blocked submission")
	}
	opened, _, err := r.journal.get(d.CommandID)
	if err != nil || opened.Handle == nil || opened.Receipt.Handle == nil {
		t.Fatal("early handle was not persisted with the admission receipt", opened, err)
	}
	assertUnknown := func(r *executorFixture) {
		t.Helper()
		observations, err := r.ObserveRuns(t.Context(), []string{d.CommandID, "missing-command"})
		if err != nil || len(observations) != 1 {
			t.Fatal("observation must only include the existing command", observations, err)
		}
		unknown := observations[0]
		if unknown.Execution != d.Execution || unknown.InstanceID != opened.Receipt.InstanceID || unknown.State != "unknown" ||
			unknown.Result != nil || unknown.Handle == nil || unknown.Handle.NativeID != opened.Handle.NativeID {
			t.Fatal("observation invented execution or lost its early handle", unknown)
		}
	}
	assertUnknown(r)
	frames, err := r.journal.pending()
	if err != nil {
		t.Fatal(err)
	}
	admitted := false
	for _, frame := range frames {
		switch message := frame.Message.(type) {
		case *p.Receipt:
			admitted = admitted || message.Admission == p.Admitted && message.Handle != nil && message.Handle.NativeID == opened.Handle.NativeID
		case *p.Event:
			if message.Kind == p.SessionOpened || message.Kind == p.ActivityStarted {
				t.Fatal("blocked input produced execution events", message)
			}
		}
	}
	if !admitted {
		t.Fatal("confirmed identity was not available before submission")
	}
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	r = testExecutor(t, config)
	defer r.Close()
	assertUnknown(r)
	current, _, err := r.journal.get(d.CommandID)
	if err != nil || len(r.sessions) != 0 || r.active[d.CommandID] || !current.Cleanup.ConfirmsRelease(false) {
		t.Fatal("restart replayed the work or lost shutdown release evidence", current, err)
	}
}
