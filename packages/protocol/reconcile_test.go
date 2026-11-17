package protocol_test

import (
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func TestReconciliationRequiresCurrentRequestIdentityAndMatchingHandles(t *testing.T) {
	refs := execution()
	handle := &p.SessionHandle{EngineID: "fake", SessionID: refs.SessionID, NativeID: "confirmed-native"}
	receipt := p.Receipt{CommandID: "command", Execution: refs, InstanceID: "instance", Admission: p.Admitted, Handle: handle}
	response := p.ReconcileResponse{NodeID: refs.NodeID, RequestID: "current-reconciliation", Observations: []p.Observation{{Cursor: p.Cursor{Execution: refs, InstanceID: "instance"}, State: "unknown", Handle: handle}}}
	for _, message := range []p.Message{receipt, response, p.ReconcileRequest{NodeID: refs.NodeID, RequestID: "current-reconciliation", Known: []p.Cursor{{Execution: refs}}}} {
		encoded, err := p.Encode("message", message)
		if err != nil {
			t.Fatal(err)
		}
		frame, err := p.Decode(encoded)
		if err != nil {
			t.Fatal(err)
		}
		again, err := p.Encode(frame.ID, frame.Message)
		if err != nil || string(again) != string(encoded) {
			t.Fatal("early native identity or reconciliation identity was lost", string(again), err)
		}
	}
	for _, message := range []p.Message{p.ReconcileRequest{NodeID: refs.NodeID}, p.ReconcileResponse{NodeID: refs.NodeID}} {
		if _, err := p.Encode("missing-request", message); err == nil {
			t.Fatal("accepted a snapshot with no request identity", message)
		}
	}
	wrong := *handle
	wrong.SessionID = "another-session"
	receipt.Handle = &wrong
	if _, err := p.Encode("wrong-receipt", receipt); err == nil {
		t.Fatal("receipt accepted a handle for another logical session")
	}
	response.Observations[0].Handle = &wrong
	if _, err := p.Encode("wrong-snapshot", response); err == nil {
		t.Fatal("snapshot accepted a handle for another logical session")
	}
}

func TestReconciledSnapshotCannotClaimTwoNativeHistories(t *testing.T) {
	terminal := result()
	handle := &p.SessionHandle{EngineID: "fake", SessionID: terminal.Execution.SessionID, NativeID: "native", Metadata: map[string]string{"home": "/original-history"}}
	terminal.Handle = handle
	observation := p.Observation{Cursor: p.Cursor{Execution: terminal.Execution, InstanceID: terminal.InstanceID, LastSeq: terminal.Seq}, State: string(terminal.State), Result: &terminal, Handle: handle}
	response := p.ReconcileResponse{NodeID: terminal.Execution.NodeID, RequestID: "reconcile-current", Observations: []p.Observation{observation}}
	if _, err := p.Encode("matching", response); err != nil {
		t.Fatal("matching snapshot and terminal identity was rejected", err)
	}
	for _, field := range []string{"native", "metadata"} {
		t.Run(field, func(t *testing.T) {
			changed := *handle
			if field == "native" {
				changed.NativeID = "another-native"
			} else {
				changed.Metadata = map[string]string{"home": "/different-history"}
			}
			response.Observations[0].Handle = &changed
			if _, err := p.Encode("conflicting", response); err == nil {
				t.Fatal("snapshot and terminal claimed different native histories")
			}
		})
	}
}
