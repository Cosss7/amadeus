package executor

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/localdb"
)

func storeLegacyCommand(t *testing.T, db *localdb.Database, kind, stage string, receipt p.Receipt, fingerprint string) {
	t.Helper()
	body, err := json.Marshal(struct {
		Kind        string      `json:"kind"`
		Stage       string      `json:"stage,omitempty"`
		CommandID   string      `json:"commandId"`
		Execution   p.Execution `json:"execution"`
		Receipt     p.Receipt   `json:"receipt"`
		Fingerprint string      `json:"fingerprint"`
	}{kind, stage, receipt.CommandID, receipt.Execution, receipt, fingerprint})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.DB.Exec("insert into command(id,body) values(?,?)", receipt.CommandID, string(body)); err != nil {
		t.Fatal(err)
	}
}

func legacyFingerprint(t *testing.T, kind string, command any) string {
	t.Helper()
	payload, err := json.Marshal(command)
	if err != nil {
		t.Fatal(err)
	}
	frame, err := json.Marshal(legacyCommandFrame{Version: legacyCommandFrameVersion, ID: "command", Type: kind, Payload: payload})
	if err != nil {
		t.Fatal(err)
	}
	return string(frame)
}

func TestLegacyCommandsMigrateBeforeRecovery(t *testing.T) {
	config := testConfig(t)
	old, err := localdb.Open(config.databasePath, InitSchema)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	d := testDispatch(config)
	d.Config.EngineID = "dsh"
	d.Config.Options.ReasoningEffort = "high"
	d.Resume = &p.SessionHandle{EngineID: "dsh", SessionID: d.Execution.SessionID, NativeID: "existing-native",
		Binding: p.SessionBinding{Cwd: "/repo", Home: "/history"}}
	encodedDispatch, err := json.Marshal(d)
	if err != nil {
		t.Fatal(err)
	}
	var payload map[string]any
	if err := json.Unmarshal(encodedDispatch, &payload); err != nil {
		t.Fatal(err)
	}
	payload["resume"].(map[string]any)["metadata"] = map[string]string{"cwd": "/repo", "home": "/history", "resume": "true"}
	payload["config"].(map[string]any)["options"].(map[string]any)["maxTokens"] = 1024
	storeLegacyCommand(t, old, "dispatch", "admitted", p.Receipt{CommandID: d.CommandID, Execution: d.Execution, Admission: p.Admitted}, legacyFingerprint(t, "dispatch", payload))

	cancel := p.Cancel{CommandID: "stop-command", Execution: d.Execution, InstanceID: "old-instance", Reason: "stop a known instance"}
	stop := &p.StopEvidence{Mode: p.InterruptProcess, ActivityStopped: true, Root: p.ExitExited, Workload: p.ExitExited}
	storeLegacyCommand(t, old, "cancel", "", p.Receipt{CommandID: cancel.CommandID, Execution: d.Execution, InstanceID: cancel.InstanceID, Admission: p.Accepted, Stop: stop}, legacyFingerprint(t, "cancel", cancel))
	if err := old.Close(); err != nil {
		t.Fatal(err)
	}

	r := testExecutor(t, config)
	defer r.Close()
	dispatch, found, err := r.journal.get(d.CommandID)
	if err != nil || !found || dispatch.Dispatch == nil || dispatch.Dispatch.Input != d.Input ||
		dispatch.Dispatch.Resume == nil || *dispatch.Dispatch.Resume != *d.Resume || dispatch.Dispatch.Config != d.Config ||
		dispatch.Receipt.Admission != p.Rejected || dispatch.Receipt.SessionNotCreated {
		t.Fatal("migration lost the original resume identity or its recovery decision", dispatch, err)
	}
	stopped, found, err := r.journal.get(cancel.CommandID)
	if err != nil || !found || stopped.Cancel == nil || *stopped.Cancel != cancel || !stopped.Receipt.Stop.ConfirmsRelease(false) {
		t.Fatal("migration lost the original cancellation or its release proof", stopped, err)
	}
	if err := r.Handle(t.Context(), &d); err != nil {
		t.Fatal("migrated dispatch could not be replayed", err)
	}
	if err := r.Handle(t.Context(), &cancel); err != nil {
		t.Fatal("migrated cancellation could not be replayed", err)
	}
	cancel.Reason = "different request with the same ID"
	if err := r.Handle(t.Context(), &cancel); !errors.Is(err, adapter.ErrConflict) {
		t.Fatal("changed cancellation replay was accepted", err)
	}
	var legacyRecords int
	if err := r.database.DB.QueryRow("select count(*) from command where json_type(body, '$.fingerprint') is not null").Scan(&legacyRecords); err != nil || legacyRecords != 0 {
		t.Fatal("legacy record representation remains", legacyRecords, err)
	}
}

func TestCorruptLegacyCommandRollsBackMigration(t *testing.T) {
	config := testConfig(t)
	old, err := localdb.Open(config.databasePath, InitSchema)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	d := testDispatch(config)
	encoded := legacyFingerprint(t, "dispatch", d)
	receipt := p.Receipt{CommandID: d.CommandID, Execution: d.Execution, Admission: p.Admitted}
	storeLegacyCommand(t, old, "dispatch", "admitted", receipt, encoded)
	receipt.CommandID = "broken-command"
	storeLegacyCommand(t, old, "dispatch", "admitted", receipt, "damaged frame")
	if err := old.Close(); err != nil {
		t.Fatal(err)
	}

	if opened, err := localdb.Open(config.databasePath, InitSchema); err == nil {
		opened.Close()
		t.Fatal("database accepted a damaged recorded command")
	} else if !strings.Contains(err.Error(), "broken-command") {
		t.Fatal("migration diagnostic lost the failed command identity", err)
	}
	unchanged, err := localdb.Open(config.databasePath)
	if err != nil {
		t.Fatal(err)
	}
	defer unchanged.Close()
	var fingerprint string
	if err := unchanged.DB.QueryRow("select json_extract(body, '$.fingerprint') from command where id=?", d.CommandID).Scan(&fingerprint); err != nil || fingerprint != encoded {
		t.Fatal("failed migration partially rewrote command history", err)
	}
}
