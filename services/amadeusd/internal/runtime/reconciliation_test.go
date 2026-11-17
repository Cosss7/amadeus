package runtime

import (
	"context"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/fake"
)

func TestEarlyNativeHandleSurvivesUnknownRestartAndKeepsRequestAssociation(t *testing.T) {
	config := testConfig(t)
	driver := &heldSubmitDriver{Driver: fake.New(), submitting: make(chan struct{}), release: make(chan struct{})}
	registry := &engine.Registry{}
	if err := registry.Register(driver); err != nil {
		t.Fatal(err)
	}
	r, err := New(config, registry, []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: driver.Definition().Capabilities}})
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
	request := p.ReconcileRequest{NodeID: config.NodeID, RequestID: "before-restart", Known: []p.Cursor{{Execution: d.Execution}}}
	if err := r.Handle(context.Background(), &request); err != nil {
		t.Fatal(err)
	}
	frames, err := r.journal.pending()
	if err != nil {
		t.Fatal(err)
	}
	admitted, snapshot := false, false
	for _, data := range frames {
		frame, err := p.Decode(data)
		if err != nil {
			t.Fatal(err)
		}
		switch message := frame.Message.(type) {
		case *p.Receipt:
			admitted = admitted || message.Admission == p.Admitted && message.Handle != nil && message.Handle.NativeID == opened.Handle.NativeID
		case *p.Event:
			if message.Kind == p.SessionOpened || message.Kind == p.ActivityStarted {
				t.Fatal("blocked input produced execution events", message)
			}
		case *p.ReconcileResponse:
			if message.RequestID != request.RequestID || len(message.Observations) != 1 || message.Observations[0].State != "unknown" || message.Observations[0].Handle == nil || message.Observations[0].Handle.NativeID != opened.Handle.NativeID {
				t.Fatal("snapshot invented execution or lost its early handle", message)
			}
			snapshot = true
		}
	}
	if !admitted || !snapshot {
		t.Fatal("confirmed identity was not available before submission", admitted, snapshot)
	}
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	r = testRuntime(t, config)
	request.RequestID = "after-restart"
	if err := r.Handle(context.Background(), &request); err != nil {
		t.Fatal(err)
	}
	frames, err = r.journal.pending()
	if err != nil {
		t.Fatal(err)
	}
	requests := map[string]bool{}
	for _, data := range frames {
		frame, err := p.Decode(data)
		if err != nil {
			t.Fatal(err)
		}
		if response, ok := frame.Message.(*p.ReconcileResponse); ok {
			requests[response.RequestID] = true
			if len(response.Observations) != 1 || response.Observations[0].State != "unknown" || response.Observations[0].Handle == nil || response.Observations[0].Handle.NativeID != opened.Handle.NativeID {
				t.Fatal("restart fabricated a queued/running activity or changed native identity", response)
			}
		}
	}
	if !requests["before-restart"] || !requests["after-restart"] || len(r.sessions) != 0 || !r.active[d.CommandID] {
		t.Fatal("outbox snapshots lost request identity or unknown work was replayed", requests)
	}
}
