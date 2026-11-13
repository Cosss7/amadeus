package main

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/png"
	"io"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	p "github.com/Cosss7/tina/packages/protocol"
	"github.com/Cosss7/tina/services/control-plane/internal/project"
)

func TestDeliveryArtifactAPIServesSavedSnapshotsWithinTheirProject(t *testing.T) {
	store, server := testAPI(t)
	ctx := context.Background()
	created, err := store.CreateProject(ctx, "delivery-project", "交付项目", "human:local")
	if err != nil {
		t.Fatal(err)
	}
	other, err := store.CreateProject(ctx, "other-project", "另一项目", "human:local")
	if err != nil {
		t.Fatal(err)
	}
	demand, err := store.CreateDemand(ctx, created.ID, "任务详情居中", "交付样式与截图", "human:local")
	if err != nil {
		t.Fatal(err)
	}
	plan, err := store.RequestPlan(ctx, created.ID, demand.ID, "human:local")
	if err != nil {
		t.Fatal(err)
	}
	if err := store.RecordOutcome(ctx, plan.Run.ID, `{"summary":"实现居中弹窗","cards":[{"key":"dialog","title":"调整详情布局","acceptance":["居中且可关闭"],"deps":[]}]}`, ""); err != nil {
		t.Fatal(err)
	}
	board, err := store.Board(ctx, created.ID)
	if err != nil || len(board.Approvals) != 1 {
		t.Fatal("expected one pending plan", board, err)
	}
	decision, err := store.DecidePlan(ctx, created.ID, board.Approvals[0].ID, "approved", "", "human:local")
	if err != nil || len(decision.Tasks) != 1 {
		t.Fatal("expected one approved task", decision, err)
	}
	task := decision.Tasks[0]
	agents, err := store.Agents(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	var worker project.Agent
	for _, agent := range agents {
		if agent.Role == "worker" {
			worker = agent
		}
	}
	repository := filepath.ToSlash(t.TempDir())
	worker, err = store.ConfigureAgent(ctx, created.ID, worker.ID, "Worker", "dsh", "delivery-node", repository, "human:local")
	if err != nil {
		t.Fatal(err)
	}
	if err := store.EnrollNode(ctx, "delivery-node", "本机执行", strings.Repeat("a", 32)); err != nil {
		t.Fatal(err)
	}
	registration := p.Register{
		NodeID: "delivery-node", Name: "本机执行", Version: "test", MaxConcurrent: 1,
		Engines: []p.EngineRegistration{{ID: "dsh", Capabilities: p.Capabilities{Interrupt: p.InterruptProcess}}},
		Agents:  []p.AgentRegistration{{ID: worker.ID, ProjectID: created.ID, Role: "worker", EngineID: "dsh"}},
	}
	if err := store.RegisterNode(ctx, registration); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Dispatch(ctx, created.ID, task.ID, "human:local"); err != nil {
		t.Fatal(err)
	}
	dispatch, err := store.Claim(ctx, registration)
	if err != nil || dispatch == nil || dispatch.Workspace == nil {
		t.Fatal("expected a frozen task workspace dispatch", dispatch, err)
	}
	artifactPath := "/api/runs/" + dispatch.Execution.RunID + "/delivery/artifacts/"
	call(t, server, "GET", artifactPath+"validation.txt?project="+created.ID, "", http.StatusNotFound, nil)
	receipt := p.Receipt{Execution: dispatch.Execution, CommandID: dispatch.CommandID, InstanceID: "delivery-instance", Admission: p.Accepted}
	if err := store.Receive(ctx, registration.NodeID, p.Frame{ID: "delivery-receipt", Message: &receipt}); err != nil {
		t.Fatal(err)
	}
	started := p.Event{Execution: dispatch.Execution, CommandID: dispatch.CommandID, InstanceID: receipt.InstanceID, Seq: 1, OccurredAt: time.Now().UTC(), Kind: p.ActivityStarted}
	if err := store.Receive(ctx, registration.NodeID, p.Frame{ID: "delivery-started", Message: &started}); err != nil {
		t.Fatal(err)
	}
	validation := []byte("node --test\n验证通过：关闭后焦点返回任务卡片。\n")
	preview := image.NewRGBA(image.Rect(0, 0, 2, 2))
	preview.Set(0, 0, color.RGBA{R: 47, G: 111, B: 237, A: 255})
	var pngBytes bytes.Buffer
	if err := png.Encode(&pngBytes, preview); err != nil {
		t.Fatal(err)
	}
	result := p.Result{
		Execution: dispatch.Execution, CommandID: dispatch.CommandID, InstanceID: receipt.InstanceID,
		Seq: 2, OccurredAt: time.Now().UTC(), State: p.Completed,
		Output: `{"state":"done","summary":"详情已居中","artifacts":[{"path":"model-only.png"}]}`,
		Stop:   &p.StopEvidence{Mode: p.InterruptProcess, ActivityStopped: true, Root: p.ExitExited, Workload: p.ExitExited},
		Delivery: &p.Delivery{
			WorkspaceID: dispatch.Workspace.ID, Repository: dispatch.Config.Cwd,
			Cwd: filepath.Join(repository, ".tina", "worktrees", task.ID), BaseRevision: strings.Repeat("b", 40),
			Diff: "--- a/styles.css\n+++ b/styles.css\n@@ -1 +1 @@\n-margin-left: auto;\n+margin: auto;\n",
			Artifacts: []p.DeliveryArtifact{
				{Name: "validation.txt", MediaType: "text/plain", Data: validation},
				{Name: "界面 预览.png", MediaType: "image/png", Data: pngBytes.Bytes()},
			},
		},
	}
	if err := store.Receive(ctx, registration.NodeID, p.Frame{ID: "delivery-result", Message: &result}); err != nil {
		t.Fatal(err)
	}
	var original project.RunDetail
	call(t, server, "GET", "/api/runs/"+dispatch.Execution.RunID+"?project="+created.ID, "", http.StatusOK, &original)
	if original.Report == nil || original.Report.Delivery == nil {
		t.Fatal("delivery result was not saved in its report", original)
	}
	before, err := store.Events(ctx, created.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, frameID := range []string{"delivery-result", "delivery-replayed-result"} {
		if err := store.Receive(ctx, registration.NodeID, p.Frame{ID: frameID, Message: &result}); err != nil {
			t.Fatal(err)
		}
	}
	after, err := store.Events(ctx, created.ID)
	if err != nil || len(after) != len(before) {
		t.Fatal("replayed delivery created business events", len(before), len(after), err)
	}
	var replayed project.RunDetail
	call(t, server, "GET", "/api/runs/"+dispatch.Execution.RunID+"?project="+created.ID, "", http.StatusOK, &replayed)
	if replayed.Report == nil || replayed.Report.ID != original.Report.ID || replayed.Report.Delivery == nil || replayed.Report.Delivery.Diff != result.Delivery.Diff {
		t.Fatal("replayed result replaced the report snapshot", replayed)
	}
	if err := store.NodeOffline(ctx, registration.NodeID); err != nil {
		t.Fatal(err)
	}
	for _, artifact := range result.Delivery.Artifacts {
		response, err := server.Client().Get(server.URL + artifactPath + url.PathEscape(artifact.Name) + "?project=" + created.ID)
		if err != nil {
			t.Fatal(err)
		}
		data, readErr := io.ReadAll(response.Body)
		response.Body.Close()
		if readErr != nil {
			t.Fatal(readErr)
		}
		if response.StatusCode != http.StatusOK || !bytes.Equal(data, artifact.Data) {
			t.Fatalf("%s: status=%d, snapshot bytes changed", artifact.Name, response.StatusCode)
		}
		if response.Header.Get("Content-Type") != artifact.MediaType || response.Header.Get("X-Content-Type-Options") != "nosniff" {
			t.Fatal("artifact response did not preserve its safe media type", response.Header)
		}
		call(t, server, "GET", artifactPath+url.PathEscape(artifact.Name)+"?project="+other.ID, "", http.StatusNotFound, nil)
	}
	call(t, server, "GET", artifactPath+"missing.png?project="+created.ID, "", http.StatusNotFound, nil)
	call(t, server, "GET", artifactPath+"model-only.png?project="+created.ID, "", http.StatusNotFound, nil)
}
