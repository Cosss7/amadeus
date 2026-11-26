package executor

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/localdb"
)

func TestAuthorizationUpdatesRejectInvalidPoliciesAndApplyNarrowingImmediately(t *testing.T) {
	config := testConfig(t)
	outer := config.Roots[0]
	inner := filepath.Join(outer, "retained")
	if err := os.Mkdir(inner, 0700); err != nil {
		t.Fatal(err)
	}
	r := testExecutor(t, config)
	t.Cleanup(func() { r.Close() })
	if err := bindFixtureProject(r, "retained", inner); err != nil {
		t.Fatal(err)
	}
	allowed := func(projectID, repository string) bool {
		r.mu.Lock()
		defer r.mu.Unlock()
		return r.allowRepository(projectID, repository) == nil
	}
	if !allowed("project", outer) || !allowed("retained", inner) {
		t.Fatal("initial policy does not allow both repositories")
	}
	if err := r.UpdateAuthorization([]string{inner, filepath.Join(outer, "missing")}); err == nil {
		t.Fatal("authorization update accepted a missing root")
	}
	if !allowed("project", outer) || !allowed("retained", inner) {
		t.Fatal("invalid root update changed the current policy")
	}
	if err := r.UpdateAuthorization([]string{inner}); err != nil {
		t.Fatal(err)
	}
	if allowed("project", outer) || !allowed("retained", inner) {
		t.Fatal("narrowed policy did not take effect immediately")
	}
}

func TestJournalOwnershipAndAuthorizationReloadDoNotRestartWork(t *testing.T) {
	config := testConfig(t)
	r := testExecutor(t, config)
	if duplicate, err := localdb.Open(config.databasePath, InitSchema); err == nil {
		duplicate.Close()
		t.Fatal("two daemons own the same ledger")
	}
	dispatch := testDispatch(config)
	dispatch.Config.Options = map[string]json.RawMessage{"delayMs": json.RawMessage(`-1`)}
	if err := r.Handle(context.Background(), &dispatch); err != nil {
		t.Fatal(err)
	}
	before := waitRecord(t, r, func(rec record) bool { return rec.Started })
	// A narrower root affects future inputs while the admitted activity continues.
	if err := r.UpdateAuthorization([]string{t.TempDir()}); err != nil {
		t.Fatal(err)
	}
	r.mu.Lock()
	current, _, err := r.journal.get(dispatch.CommandID)
	r.mu.Unlock()
	if err != nil || current.Result != nil || current.Receipt.InstanceID != before.Receipt.InstanceID {
		t.Fatal(current, err)
	}
	next := dispatch
	next.CommandID = "unauthorized"
	next.Execution.RunID = "next"
	next.Execution.ActivityID = "next"
	next.Execution.SessionID = "next"
	if err := r.Handle(context.Background(), &next); err != nil {
		t.Fatal(err)
	}
	rejected := waitCommand(t, r, next.CommandID, func(rec record) bool { return rec.Receipt.Admission == p.Rejected })
	if rejected.Receipt.Failure.Code != "local_policy" {
		t.Fatal(rejected)
	}
	if err := r.Quiesce(); err != nil {
		t.Fatal(err)
	}
	stopped := waitRecord(t, r, func(rec record) bool { return rec.Result != nil })
	if stopped.Result.State != p.Cancelled || !stopped.Result.Stop.ConfirmsStop() {
		t.Fatal(stopped)
	}
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	database, err := localdb.Open(config.databasePath, InitSchema)
	if err != nil {
		t.Fatal(err)
	}
	database.Close()
}
