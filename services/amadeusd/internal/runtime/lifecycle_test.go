package runtime

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func TestAuthorizationUpdatesRejectInvalidPoliciesAndApplyNarrowingImmediately(t *testing.T) {
	config := testConfig(t)
	outer := config.Roots[0]
	inner := filepath.Join(outer, "retained")
	if err := os.Mkdir(inner, 0700); err != nil {
		t.Fatal(err)
	}
	config.Projects = append(config.Projects, p.ProjectAuthorization{ID: "retained", Repository: inner})
	r := testRuntime(t, config)
	t.Cleanup(func() { r.Close() })
	allowed := func(projectID, repository string) bool {
		r.mu.Lock()
		defer r.mu.Unlock()
		return r.allowRepository(config.NodeID, projectID, repository) == nil
	}
	if !allowed("project", outer) || !allowed("retained", inner) {
		t.Fatal("initial policy does not allow both repositories")
	}
	if err := r.UpdateAuthorization([]string{inner, filepath.Join(outer, "missing")}, config.Projects); err == nil {
		t.Fatal("authorization update accepted a missing root")
	}
	if !allowed("project", outer) || !allowed("retained", inner) {
		t.Fatal("invalid root update changed the current policy")
	}
	if err := r.UpdateAuthorization([]string{inner}, config.Projects); err != nil {
		t.Fatal(err)
	}
	if allowed("project", outer) || !allowed("retained", inner) {
		t.Fatal("narrowed policy did not take effect before reconnect")
	}
	duplicate := []p.ProjectAuthorization{config.Projects[0], config.Projects[0]}
	if err := r.UpdateAuthorization([]string{outer}, duplicate); err == nil {
		t.Fatal("authorization update accepted duplicate projects")
	}
	if allowed("project", outer) || !allowed("retained", inner) {
		t.Fatal("invalid project update changed the current policy")
	}
}

func TestRepeatedEmptyAuthorizationUpdatesDoNotReconnect(t *testing.T) {
	for _, state := range []string{"initially empty", "after revocation"} {
		t.Run(state, func(t *testing.T) {
			config := testConfig(t)
			if state == "initially empty" {
				config.Projects = []p.ProjectAuthorization{}
			}
			r := testRuntime(t, config)
			defer r.Close()
			if state == "after revocation" {
				if err := r.UpdateAuthorization(config.Roots, []p.ProjectAuthorization{}); err != nil {
					t.Fatal(err)
				}
				select {
				case <-r.reconnect:
				default:
					t.Fatal("revoking project authorization did not request registration refresh")
				}
			}
			for _, projects := range [][]p.ProjectAuthorization{{}, nil, {}} {
				if err := r.UpdateAuthorization(config.Roots, projects); err != nil {
					t.Fatal(err)
				}
				select {
				case <-r.reconnect:
					t.Fatal("unchanged empty authorization requested a reconnect")
				default:
				}
				encoded, err := p.Encode("registration", r.registration)
				if err != nil {
					t.Fatal(err)
				}
				var wire struct {
					Payload struct {
						Projects json.RawMessage `json:"projects"`
					} `json:"payload"`
				}
				if err := json.Unmarshal(encoded, &wire); err != nil {
					t.Fatal(err)
				}
				if string(wire.Payload.Projects) != "[]" {
					t.Fatal("empty project registration must be a JSON array", string(encoded))
				}
			}
		})
	}
}

func TestJournalOwnershipAndAuthorizationReloadDoNotRestartWork(t *testing.T) {
	config := testConfig(t)
	r := testRuntime(t, config)
	if duplicate, err := openJournal(config.Database); err == nil {
		duplicate.close()
		t.Fatal("two daemons own the same ledger")
	}
	dispatch := testDispatch(config)
	dispatch.Config.Options = map[string]json.RawMessage{"delayMs": json.RawMessage(`-1`)}
	if err := r.Handle(context.Background(), &dispatch); err != nil {
		t.Fatal(err)
	}
	before := waitRecord(t, r, func(rec record) bool { return rec.Started })
	// Removing a grant affects future inputs, not an already authorized native activity.
	if err := r.UpdateAuthorization(config.Roots, nil); err != nil {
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
	journal, err := openJournal(config.Database)
	if err != nil {
		t.Fatal(err)
	}
	journal.close()
}
