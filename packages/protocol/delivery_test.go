package protocol_test

import (
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func TestDeliveryAndWorkspaceRoundTrip(t *testing.T) {
	r := result()
	r.Stop = &p.StopEvidence{Mode: p.InterruptNone, ActivityStopped: true, Root: p.ExitNotApplicable, Workload: p.ExitNotApplicable}
	r.Delivery = &p.Delivery{WorkspaceID: "task", Repository: "/repo", Cwd: "/repo/.amadeus/worktrees/task", BaseRevision: "abc", Diff: "diff", Artifacts: []p.DeliveryArtifact{{Name: "validation.txt", MediaType: "text/plain", Data: []byte("ok")}}}
	encoded, err := p.Encode("result", r)
	if err != nil {
		t.Fatal(err)
	}
	frame, err := p.Decode(encoded)
	if err != nil {
		t.Fatal(err)
	}
	if string(frame.Message.(*p.Result).Delivery.Artifacts[0].Data) != "ok" {
		t.Fatal("delivery bytes changed")
	}
	dispatch := p.Dispatch{CommandID: "cmd", Execution: execution(), Config: p.SessionConfig{EngineID: "fake", Cwd: "/repo"}, Input: "work", Workspace: &p.WorkspaceRequest{ID: "task"}}
	encoded, err = p.Encode("dispatch", dispatch)
	if err != nil {
		t.Fatal(err)
	}
	frame, err = p.Decode(encoded)
	if err != nil {
		t.Fatal(err)
	}
	if frame.Message.(*p.Dispatch).Workspace.ID != dispatch.Workspace.ID {
		t.Fatal("workspace identity changed")
	}
	r.Stop = nil
	if _, err := p.Encode("result", r); err == nil {
		t.Fatal("unproven cleanup claimed a complete delivery")
	}
	r.Delivery.Diagnostic = "cleanup pending"
	if _, err := p.Encode("result", r); err != nil {
		t.Fatal(err)
	}
	r.Delivery.Artifacts[0].Name = "../escape.txt"
	if _, err := p.Encode("result", r); err == nil {
		t.Fatal("unsafe artifact name accepted")
	}
}
