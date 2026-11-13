package project

import (
	"bytes"
	"path/filepath"
	"strings"
	"testing"
	"time"

	p "github.com/Cosss7/tina/packages/protocol"
)

func deliverySetup(t *testing.T, filename string) (*Service, Task, p.Register) {
	t.Helper()
	s := openTest(t, filename)
	task := planned(t, s, "p")
	agents, _ := s.Agents(testCtx, "p")
	var worker Agent
	for _, agent := range agents {
		if agent.Role == "worker" {
			worker = agent
		}
	}
	worker, err := s.ConfigureAgent(testCtx, "p", worker.ID, "Worker", "dsh", "node", "C:/repo", "human")
	if err != nil {
		t.Fatal(err)
	}
	if err := s.EnrollNode(testCtx, "node", "local", strings.Repeat("a", 32)); err != nil {
		t.Fatal(err)
	}
	registration := p.Register{NodeID: "node", Name: "local", Version: "test", MaxConcurrent: 1,
		Engines: []p.EngineRegistration{{ID: "dsh", Capabilities: p.Capabilities{Interrupt: p.InterruptProcess}}},
		Agents:  []p.AgentRegistration{{ID: worker.ID, ProjectID: "p", Role: "worker", EngineID: "dsh"}}}
	if err := s.RegisterNode(testCtx, registration); err != nil {
		t.Fatal(err)
	}
	return s, task, registration
}

func deliveryResult(d *p.Dispatch, text string) *p.Result {
	return &p.Result{Execution: d.Execution, CommandID: d.CommandID, InstanceID: "instance-" + d.Execution.RunID,
		Seq: 1, OccurredAt: time.Now().UTC(), State: p.Completed, Output: goodReport,
		Stop: &p.StopEvidence{Mode: p.InterruptProcess, ActivityStopped: true, Root: p.ExitExited, Workload: p.ExitExited},
		Delivery: &p.Delivery{WorkspaceID: d.Workspace.ID, Repository: "C:/repo", Cwd: "C:/repo/.tina/worktrees/task",
			BaseRevision: strings.Repeat("a", 40), Diff: text,
			Artifacts: []p.DeliveryArtifact{{Name: "validation.txt", MediaType: "text/plain", Data: []byte(text)}}}}
}

func TestDeliverySnapshotsSurviveReworkAndRestart(t *testing.T) {
	filename := filepath.Join(t.TempDir(), "control.db")
	s, task, registration := deliverySetup(t, filename)
	if _, err := s.Dispatch(testCtx, "p", task.ID, "human"); err != nil {
		t.Fatal(err)
	}
	d, err := s.Claim(testCtx, registration)
	if err != nil || d == nil || d.Workspace == nil || d.Workspace.ID != task.ID {
		t.Fatal(d, err)
	}
	first := deliveryResult(d, "first diff")
	for _, frameID := range []string{"first", "first-replay"} {
		if err := s.Receive(testCtx, "node", p.Frame{ID: frameID, Message: first}); err != nil {
			t.Fatal(err)
		}
	}
	detail, _ := s.InspectRun(testCtx, "p", d.Execution.RunID)
	if detail.Report == nil || detail.Report.Delivery == nil || detail.Report.Delivery.Diff != "first diff" {
		t.Fatal(detail)
	}
	if _, err := s.Review(testCtx, "p", task.ID, detail.Report.ID, "rejected", "窗口四周增加留白", "human"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.PostMessage(testCtx, "p", task.ID, "more", "保留关闭后的焦点", "", "human"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Dispatch(testCtx, "p", task.ID, "human"); err != nil {
		t.Fatal(err)
	}
	secondDispatch, err := s.Claim(testCtx, registration)
	if err != nil || secondDispatch == nil || secondDispatch.Workspace.ID != d.Workspace.ID || !strings.Contains(secondDispatch.Input, "窗口四周增加留白") || !strings.Contains(secondDispatch.Input, "保留关闭后的焦点") {
		t.Fatal(secondDispatch, err)
	}
	second := deliveryResult(secondDispatch, "second diff")
	if err := s.Receive(testCtx, "node", p.Frame{ID: "second", Message: second}); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = openTest(t, filename)
	for _, result := range []*p.Result{first, second} {
		actual, err := s.InspectRun(testCtx, "p", result.Execution.RunID)
		if err != nil || actual.Report == nil || actual.Report.Delivery == nil || actual.Report.Delivery.Diff != result.Delivery.Diff || string(actual.Report.Delivery.Artifacts[0].Data) != result.Delivery.Diff {
			t.Fatal(actual, err)
		}
	}
	board, _ := s.Board(testCtx, "p")
	for _, card := range board.Cards {
		if card.ID == task.ID && (card.Workspace == nil || card.Workspace.NodeID != "node" || card.Workspace.Repository != "C:/repo") {
			t.Fatal(card)
		}
	}
	if _, err := s.InspectRun(testCtx, "other", d.Execution.RunID); code(err) != "not_found" {
		t.Fatal("cross-project delivery readable", err)
	}
}

func TestDeliveryRejectsWrongWorkspaceAndChangedBinding(t *testing.T) {
	s, task, registration := deliverySetup(t, ":memory:")
	if _, err := s.Dispatch(testCtx, "p", task.ID, "human"); err != nil {
		t.Fatal(err)
	}
	d, err := s.Claim(testCtx, registration)
	if err != nil || d == nil {
		t.Fatal(d, err)
	}
	result := deliveryResult(d, "diff")
	result.Delivery.WorkspaceID = "other-task"
	if err := s.Receive(testCtx, "node", p.Frame{ID: "forged", Message: result}); code(err) != "conflict" {
		t.Fatal("accepted another task's delivery", err)
	}
	result.Delivery.WorkspaceID = task.ID
	result.Delivery.Repository = "C:/different-repo"
	if err := s.Receive(testCtx, "node", p.Frame{ID: "forged-repo", Message: result}); code(err) != "conflict" {
		t.Fatal("accepted another repository's delivery", err)
	}
	result.Delivery.Repository = d.Config.Cwd
	if err := s.Receive(testCtx, "node", p.Frame{ID: "valid", Message: result}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ConfigureAgent(testCtx, "p", d.Execution.AgentID, "Worker", "dsh", "node", "C:/different-repo", "human"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Dispatch(testCtx, "p", task.ID, "human"); code(err) != "conflict" {
		t.Fatal("silently moved task workspace", err)
	}
}

func TestLegacyFactsRemainIdempotentAfterProtocolUpgrade(t *testing.T) {
	s, _, dispatch := executionSetup(t)
	result := &p.Result{Execution: dispatch.Execution, CommandID: dispatch.CommandID, InstanceID: "legacy", Seq: 1, OccurredAt: time.Now().UTC(), State: p.Completed, Output: goodPlan}
	frame := p.Frame{ID: "legacy-result", Message: result}
	if err := s.Receive(testCtx, "node", frame); err != nil {
		t.Fatal(err)
	}
	encoded, err := p.Encode(frame.ID, result)
	if err != nil {
		t.Fatal(err)
	}
	legacy := bytes.Replace(encoded, []byte(`"version":2`), []byte(`"version":1`), 1)
	if _, err := s.db.Exec("update execution_fact set frame=? where message_id=?", legacy, frame.ID); err != nil {
		t.Fatal(err)
	}
	before, _ := s.Events(testCtx, "p")
	if err := s.Receive(testCtx, "node", frame); err != nil {
		t.Fatal("legacy replay conflicted", err)
	}
	after, _ := s.Events(testCtx, "p")
	if len(before) != len(after) {
		t.Fatal("legacy replay duplicated business effects")
	}
}
