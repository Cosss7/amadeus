package project

import (
	"path/filepath"
	"strings"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func responseFor(run Run, request, state string, seq uint64) p.ReconcileResponse {
	return p.ReconcileResponse{NodeID: "node", RequestID: request, Observations: []p.Observation{{Cursor: p.Cursor{Execution: run.Dispatch.Execution, InstanceID: "instance-" + run.ID, LastSeq: seq}, State: state}}}
}

func TestRequeueUnsentRunRefreezesNewPostsAfterRestart(t *testing.T) {
	ctx := testUserContext()
	filename := filepath.Join(t.TempDir(), "run.db")
	s := testStore(t, filename)
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	old := claim(t, s, registration)
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = testStore(t, filename)
	if _, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "offline-post", Body: "恢复后新增加的背景"}); err != nil {
		t.Fatal(err)
	}
	if err := s.RecoverLocalRuns(ctx, "node"); err != nil {
		t.Fatal(err)
	}
	abandoned, _ := s.Run(ctx, old.ID)
	if abandoned.State != "abandoned" || abandoned.NodeHeld || abandoned.ThreadHeld || abandoned.Sent {
		t.Fatal(abandoned)
	}
	current := claim(t, s, registration)
	if current.ID == old.ID || current.WorkID != old.WorkID || current.Dispatch.Input == old.Dispatch.Input || !strings.Contains(current.Dispatch.Input, "恢复后新增加的背景") {
		t.Fatal(current)
	}
}

func TestRecoveryPreservesRunWithObservedInstance(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	accept(t, s, "started", event(run, 1, p.ActivityStarted))
	if err := s.RecoverLocalRuns(ctx, "node"); err != nil {
		t.Fatal(err)
	}
	loaded, err := s.Run(ctx, run.ID)
	if err != nil || !loaded.Sent || !loaded.NeedsReconcile || !loaded.NodeHeld || !loaded.ThreadHeld || !loaded.InputAccepted {
		t.Fatal("observed execution was not retained for reconciliation", loaded, err)
	}
}

func TestStartupRecoveryRollsBackUnadmittedRunWhenMarkingUncertaintyFails(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	registration.MaxConcurrent = 2
	executionThread(t, s, project, "unadmitted")
	unadmitted := claim(t, s, registration)
	sent(t, s, unadmitted)
	executionThread(t, s, project, "admitted")
	admitted := claim(t, s, registration)
	sent(t, s, admitted)
	accept(t, s, "started", event(admitted, 1, p.ActivityStarted))
	if _, err := s.db.Exec(`create trigger reject_uncertainty before update on execution_run
		when json_extract(new.body,'$.needsReconcile')=1 begin select raise(abort,'injected recovery failure'); end`); err != nil {
		t.Fatal(err)
	}
	if err := s.RecoverLocalRuns(ctx, "node"); err == nil || !strings.Contains(err.Error(), "injected recovery failure") {
		t.Fatal("expected the uncertainty update to fail", err)
	}
	run, err := s.Run(ctx, unadmitted.ID)
	if err != nil || !run.Sent || !run.NodeHeld || run.State != "sent" {
		t.Fatal("failed recovery partially committed", run, err)
	}
}

func TestOnlyFreshCurrentSnapshotCanResolveConnectionUncertainty(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	if err := s.MarkNodeUncertain(ctx, "node"); err != nil {
		t.Fatal(err)
	}
	old := responseFor(run, "old-request", "running", 2)
	if err := s.ApplyReconciliation(ctx, "node", "old", old, "new-request"); err != nil {
		t.Fatal(err)
	}
	loaded, _ := s.Run(ctx, run.ID)
	if !loaded.NeedsReconcile || loaded.State != "unknown" {
		t.Fatal("old snapshot resolved current state", loaded)
	}
	current := responseFor(run, "new-request", "running", 2)
	if err := s.ApplyReconciliation(ctx, "node", "current", current, "new-request"); err != nil {
		t.Fatal(err)
	}
	loaded, _ = s.Run(ctx, run.ID)
	thread, _ := s.Thread(ctx, detail.Thread.ID)
	if loaded.NeedsReconcile || loaded.State != "running" || !loaded.InputAccepted || thread.Posts[0].Work.State != "running" {
		t.Fatal(loaded, thread)
	}
	if err := s.ApplyReconciliation(ctx, "node", "current-copy", current, "new-request"); err != nil {
		t.Fatal(err)
	}
	if err := s.MarkNodeUncertain(ctx, "node"); err != nil {
		t.Fatal(err)
	}
	behind := responseFor(run, "next-request", "running", 1)
	if err := s.ApplyReconciliation(ctx, "node", "behind", behind, "next-request"); err != nil {
		t.Fatal(err)
	}
	loaded, _ = s.Run(ctx, run.ID)
	if !loaded.NeedsReconcile {
		t.Fatal("older cursor resolved uncertainty", loaded)
	}
}

func TestUnknownAndMissingSnapshotNeverProveWorkDidNotRun(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	if err := s.MarkNodeUncertain(ctx, "node"); err != nil {
		t.Fatal(err)
	}
	for id, response := range map[string]p.ReconcileResponse{"unknown": responseFor(run, "request", "unknown", 0), "missing": {NodeID: "node", RequestID: "request", Observations: []p.Observation{}}} {
		if err := s.ApplyReconciliation(ctx, "node", id, response, "request"); err != nil {
			t.Fatal(err)
		}
	}
	if next, err := s.ClaimNextRun(ctx, registration); err != nil || next != nil {
		t.Fatal(next, err)
	}
	loaded, _ := s.Run(ctx, run.ID)
	if !loaded.NodeHeld || !loaded.ThreadHeld || !loaded.NeedsReconcile {
		t.Fatal(loaded)
	}
}

func TestOldResponseResultIsAppliedWithoutLosingNewerStop(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	stop := event(run, 5, p.StopReported)
	stop.Stop = provenStop()
	accept(t, s, "stop", stop)
	result := terminal(run, 4, p.Completed)
	response := responseFor(run, "old", "completed", 4)
	response.Observations[0].Result = &result
	if err := s.ApplyReconciliation(ctx, "node", "wrapper", response, "current"); err != nil {
		t.Fatal(err)
	}
	accept(t, s, "direct-result", result)
	if err := s.ApplyReconciliation(ctx, "node", "duplicate-wrapper", response, "current"); err != nil {
		t.Fatal(err)
	}
	loaded, _ := s.Run(ctx, run.ID)
	if loaded.Result == nil || loaded.NodeHeld || loaded.CleanupSeq != 5 || loaded.ThreadHeld || loaded.State != "completed" {
		t.Fatal(loaded)
	}
	changed := response
	changed.RequestID = "changed"
	requireCode(t, s.ApplyReconciliation(ctx, "node", "wrapper", changed, "changed"), "conflict")
}

func TestResponseAndItsResultCommitAtomically(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	result := terminal(run, 1, p.Completed)
	response := responseFor(run, "request", "completed", 1)
	response.Observations[0].Result = &result
	if _, err := s.db.Exec("create trigger reject_run before update on execution_run begin select raise(abort,'injected'); end"); err != nil {
		t.Fatal(err)
	}
	if err := s.ApplyReconciliation(ctx, "node", "response", response, "request"); err == nil {
		t.Fatal("accepted partial response")
	}
	var count int
	if err := s.db.QueryRow("select count(*) from execution_fact").Scan(&count); err != nil || count != 0 {
		t.Fatal(count, err)
	}
	if _, err := s.db.Exec("drop trigger reject_run"); err != nil {
		t.Fatal(err)
	}
	if err := s.ApplyReconciliation(ctx, "node", "response", response, "request"); err != nil {
		t.Fatal(err)
	}
}

func TestLateFactFromPreviousRunCannotRewriteCurrentWork(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	old := claim(t, s, registration)
	sent(t, s, old)
	rejected := p.Receipt{Execution: old.Dispatch.Execution, CommandID: old.Dispatch.CommandID, Admission: p.Rejected, Failure: &p.Failure{Code: "capacity", Message: "busy"}}
	accept(t, s, "rejected", rejected)
	next := claim(t, s, registration)
	sent(t, s, next)
	late := p.Receipt{Execution: old.Dispatch.Execution, CommandID: old.Dispatch.CommandID, Admission: p.Admitted}
	accept(t, s, "old-admitted", late)
	loaded, _ := s.Thread(ctx, detail.Thread.ID)
	session, _ := s.Session(ctx, next.Dispatch.Execution.SessionID)
	if loaded.Posts[0].Work.State != "dispatching" || !session.MayExist {
		t.Fatal("old receipt projected over current work", loaded, session)
	}
	stop := event(old, 1, p.StopReported)
	stop.Stop = provenStop()
	accept(t, s, "old-stop", stop)
	loaded, _ = s.Thread(ctx, detail.Thread.ID)
	if loaded.Posts[0].Work.State != "dispatching" {
		t.Fatal("old stop projected over current work", loaded)
	}
}

func TestTerminalSnapshotCanSupplyHandleWithoutChangingResult(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	result := terminal(run, 2, p.Completed)
	result.Stop = provenStop()
	response := responseFor(run, "old", "completed", 2)
	response.Observations[0].Result = &result
	response.Observations[0].Handle = &p.SessionHandle{EngineID: "fake", SessionID: run.Dispatch.Execution.SessionID, NativeID: "snapshot-native", Metadata: map[string]string{"home": "original"}}
	if err := s.ApplyReconciliation(ctx, "node", "snapshot", response, "current"); err != nil {
		t.Fatal(err)
	}
	loaded, _ := s.Run(ctx, run.ID)
	session, _ := s.Session(ctx, run.Dispatch.Execution.SessionID)
	if session.Handle == nil || session.Handle.NativeID != "snapshot-native" || loaded.Result == nil || loaded.Result.Handle != nil || loaded.NodeHeld || loaded.ThreadHeld {
		t.Fatal(session, loaded)
	}
}

func TestSnapshotAndResultHandleConflictDoesNotCommit(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	result := terminal(run, 2, p.Completed)
	result.Handle = &p.SessionHandle{EngineID: "fake", SessionID: run.Dispatch.Execution.SessionID, NativeID: "result-native"}
	response := responseFor(run, "request", "completed", 2)
	response.Observations[0].Result = &result
	response.Observations[0].Handle = &p.SessionHandle{EngineID: "fake", SessionID: run.Dispatch.Execution.SessionID, NativeID: "snapshot-native"}
	if err := s.ApplyReconciliation(ctx, "node", "snapshot", response, "request"); err == nil {
		t.Fatal("different native handles accepted")
	}
	session, _ := s.Session(ctx, run.Dispatch.Execution.SessionID)
	loaded, _ := s.Run(ctx, run.ID)
	if session.Handle != nil || loaded.Result != nil {
		t.Fatal("part of contradictory snapshot committed", session, loaded)
	}
}

func TestRejectedRunCanLearnStaticHandleFromOldSnapshot(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	rejected := p.Receipt{Execution: run.Dispatch.Execution, CommandID: run.Dispatch.CommandID, Admission: p.Rejected, Failure: &p.Failure{Code: "engine_open", Message: "open failed"}, Stop: provenStop()}
	accept(t, s, "rejected", rejected)
	response := responseFor(run, "old", "unknown", 0)
	response.Observations[0].Handle = &p.SessionHandle{EngineID: "fake", SessionID: run.Dispatch.Execution.SessionID, NativeID: "native-opened"}
	if err := s.ApplyReconciliation(ctx, "node", "snapshot", response, "current"); err != nil {
		t.Fatal(err)
	}
	loaded, _ := s.Run(ctx, run.ID)
	session, _ := s.Session(ctx, run.Dispatch.Execution.SessionID)
	if session.Handle == nil || loaded.NodeHeld || loaded.ThreadHeld || loaded.State != "failed" {
		t.Fatal(session, loaded)
	}
}

func TestLateFactOfPriorRunDoesNotOverwriteCurrentWork(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	old := claim(t, s, registration)
	sent(t, s, old)
	accept(t, s, "capacity", p.Receipt{CommandID: old.Dispatch.CommandID, Execution: old.Dispatch.Execution, Admission: p.Rejected, Failure: &p.Failure{Code: "capacity", Message: "busy"}})
	current := claim(t, s, registration)
	sent(t, s, current)
	stop := event(old, 1, p.StopReported)
	stop.Stop = provenStop()
	accept(t, s, "late-stop", stop)
	thread, _ := s.Thread(ctx, detail.Thread.ID)
	if thread.Posts[0].Work.State != "dispatching" || thread.Posts[0].Work.Failure != nil {
		t.Fatal("old attempt changed current Work", thread)
	}
}

func TestReceiptAndObservationPersistTheFirstNativeHandle(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	handle := &p.SessionHandle{EngineID: "fake", SessionID: run.Dispatch.Execution.SessionID, NativeID: "native", Metadata: map[string]string{"cwd": "original"}}
	receipt := p.Receipt{CommandID: run.Dispatch.CommandID, Execution: run.Dispatch.Execution, Admission: p.Admitted, InstanceID: "instance-" + run.ID, Handle: handle}
	accept(t, s, "receipt", receipt)
	session, _ := s.Session(ctx, run.Dispatch.Execution.SessionID)
	if session.Handle == nil || session.Handle.NativeID != "native" {
		t.Fatal(session)
	}
	response := responseFor(run, "request", "queued", 0)
	response.Observations[0].Handle = handle
	if err := s.ApplyReconciliation(ctx, "node", "snapshot", response, "request"); err != nil {
		t.Fatal(err)
	}
	wrong := *handle
	wrong.Metadata = map[string]string{"cwd": "other"}
	response.RequestID = "next"
	response.Observations[0].Handle = &wrong
	requireCode(t, s.ApplyReconciliation(ctx, "node", "changed", response, "next"), "conflict")
}
