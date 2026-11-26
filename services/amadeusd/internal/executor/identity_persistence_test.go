package executor

import (
	"context"
	"log"
	"strings"
	"sync"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/fake"
)

type identityFaultLog struct {
	mu   sync.Mutex
	text strings.Builder
}

func (l *identityFaultLog) Write(data []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.text.Write(data)
}

func (l *identityFaultLog) contains(text string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return strings.Contains(l.text.String(), text)
}

func identityRuntime(t *testing.T, driver engine.Driver) *executorFixture {
	t.Helper()
	config := testConfig(t)
	config.MaxConcurrent = 1
	registry := &engine.Registry{}
	if err := registry.Register(driver); err != nil {
		t.Fatal(err)
	}
	r, err := newExecutorFixture(config, registry, []p.EngineRegistration{{ID: driver.Definition().ID, Available: true, Capabilities: driver.Definition().Capabilities}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		r.journal.db.Exec("drop trigger if exists identity_fault")
		r.Close()
	})
	return r
}

func failIdentityWrites(t *testing.T, r *executorFixture) {
	t.Helper()
	if _, err := r.journal.db.Exec(`create trigger identity_fault before update on command
 when new.id='command' and json_extract(new.body,'$.receipt.instanceId') is not null
 begin select raise(abort,'identity storage unavailable'); end`); err != nil {
		t.Fatal(err)
	}
}

func captureIdentityFault(t *testing.T) *identityFaultLog {
	t.Helper()
	capture := &identityFaultLog{}
	previous := log.Writer()
	log.SetOutput(capture)
	t.Cleanup(func() { log.SetOutput(previous) })
	return capture
}

func waitIdentityFault(t *testing.T, capture *identityFaultLog, operation string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !capture.contains(operation) {
		if time.Now().After(deadline) {
			t.Fatal("the intended identity persistence fault was not reached")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestUnpersistedIdentityRetriesAndSubmitsOnce(t *testing.T) {
	driver := fake.NewScripted()
	r := identityRuntime(t, driver)
	failIdentityWrites(t, r)
	capture := captureIdentityFault(t)
	d := testDispatch(executorFixtureConfig{Config: r.config})
	if err := r.Handle(context.Background(), &d); err != nil {
		t.Fatal(err)
	}
	waitIdentityFault(t, capture, "persist execution identity")
	if _, err := r.journal.db.Exec("drop trigger identity_fault"); err != nil {
		t.Fatal(err)
	}
	completed := waitRecord(t, r, func(rec record) bool { return rec.Result != nil })
	if completed.Result.State != p.Completed || completed.Result.Handle == nil {
		t.Fatalf("identity retry did not complete the original work: %+v", completed.Result)
	}
	r.mu.Lock()
	held := r.active[d.CommandID]
	live := r.sessions[d.Execution.SessionID]
	r.mu.Unlock()
	if held || live != nil {
		t.Fatalf("completed identity retry retained resources: held=%v live=%v", held, live)
	}
	history := driver.History(completed.Result.Handle.NativeID)
	if len(history) != 2 || history[0] != d.Input {
		t.Fatalf("identity retry submitted the wrong number of inputs: %v", history)
	}
}

func TestUnpersistedIdentityCancelClosesWithoutSubmit(t *testing.T) {
	driver := fake.New()
	r := identityRuntime(t, driver)
	failIdentityWrites(t, r)
	capture := captureIdentityFault(t)
	d := testDispatch(executorFixtureConfig{Config: r.config})
	if err := r.Handle(context.Background(), &d); err != nil {
		t.Fatal(err)
	}
	waitIdentityFault(t, capture, "persist execution identity")
	stop := p.Cancel{CommandID: "cancel", Execution: d.Execution, Reason: "stop before submission"}
	if err := r.Handle(context.Background(), &stop); err != nil {
		t.Fatal(err)
	}
	r.mu.Lock()
	target, _, err := r.journal.get(d.CommandID)
	r.mu.Unlock()
	if err != nil || !target.CancelRequested || target.Result != nil || target.Receipt.InstanceID != "" {
		t.Fatal("stop was not recorded independently of native identity", target, err)
	}
	waitIdentityFault(t, capture, "persist constructed cancellation identity")
	if _, err := r.journal.db.Exec("drop trigger identity_fault"); err != nil {
		t.Fatal(err)
	}
	stopped := waitRecord(t, r, func(rec record) bool { return rec.Result != nil })
	if stopped.Result.State != p.Cancelled || stopped.Result.Stop == nil || !stopped.Result.Stop.ConfirmsStop() || stopped.Result.Handle == nil {
		t.Fatalf("stop during identity retry did not settle with cleanup evidence: %+v", stopped.Result)
	}
	cancel := waitCommand(t, r, "cancel", func(rec record) bool { return rec.Receipt.Admission == p.Accepted })
	if cancel.Receipt.Stop == nil || !cancel.Receipt.Stop.ConfirmsStop() {
		t.Fatalf("cancel receipt lost its stop proof: %+v", cancel.Receipt)
	}
	r.mu.Lock()
	held := r.active[d.CommandID]
	live := r.sessions[d.Execution.SessionID]
	r.mu.Unlock()
	if held || live != nil {
		t.Fatalf("cancelled identity retry retained resources: held=%v live=%v", held, live)
	}
	if history := driver.History(stopped.Result.Handle.NativeID); len(history) != 0 {
		t.Fatalf("cancel during identity retry submitted native input: %v", history)
	}
}
