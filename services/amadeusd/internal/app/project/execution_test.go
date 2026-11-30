package project

import (
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

type testExecutionCapacity struct {
	MaxConcurrent int
	Engines       []p.EngineRegistration
}

func executionProject(t *testing.T, s *projectFixture) (Project, testExecutionCapacity) {
	t.Helper()
	project, err := s.CreateProject(t.Context(), ProjectInput{Name: "A", Path: "/repo"})
	if err != nil {
		t.Fatal(err)
	}
	_, err = s.CreateAgent(t.Context(), AgentInput{Name: "helper", EngineID: "fake", Model: "model-one"})
	if err != nil {
		t.Fatal(err)
	}
	return project, testExecutionCapacity{MaxConcurrent: 1, Engines: []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: p.Capabilities{Resume: true, Interrupt: p.InterruptTurn}}}}
}

func executionThread(t *testing.T, s *projectFixture, project Project, clientID string) ThreadDetail {
	t.Helper()
	return executionThreadWithBody(t, s, project, clientID, "第一项")
}

func executionThreadWithBody(t *testing.T, s *projectFixture, project Project, clientID, body string) ThreadDetail {
	t.Helper()
	detail, err := s.CreateThread(t.Context(), CreateThreadInput{ClientID: clientID, ProjectID: project.ID, Title: clientID, Mention: registeredMention(t, s, "helper"), Body: body})
	if err != nil {
		t.Fatal(err)
	}
	request := pendingTestWorkspace(t, s, detail)
	if _, err := s.MarkWorkspaceDispatched(t.Context(), request); err != nil {
		t.Fatal(err)
	}
	result := workspaceResult(request, "ready")
	result.Cwd = "/repo/.amadeus/" + detail.Thread.ID
	if err := s.AcceptWorkspaceResult(t.Context(), "workspace-"+clientID, result); err != nil {
		t.Fatal(err)
	}
	return detail
}

func claim(t *testing.T, s *projectFixture, registration testExecutionCapacity) Run {
	t.Helper()
	run, err := s.ClaimNextRun(t.Context(), registration.MaxConcurrent, registration.Engines)
	if err != nil || run == nil {
		t.Fatal("no run", run, err)
	}
	return *run
}

func sent(t *testing.T, s *projectFixture, run Run) {
	t.Helper()
	if ok, err := s.MarkRunDispatched(t.Context(), run.ID); err != nil || !ok {
		t.Fatal(ok, err)
	}
}

func provenStop() *p.StopEvidence {
	return &p.StopEvidence{Mode: p.InterruptProcess, ActivityStopped: true, Root: p.ExitExited, Workload: p.ExitExited}
}

func refusedBeforeConstruction(run Run, code, message string, retryable bool) p.Receipt {
	return p.Receipt{
		Execution: run.Dispatch.Execution, CommandID: run.Dispatch.CommandID, Admission: p.Rejected,
		Phase: p.PhasePrepare, Failure: &p.Failure{Code: code, Message: message},
		Stop:              &p.StopEvidence{Mode: p.InterruptNone, ActivityStopped: true, Root: p.ExitNotApplicable, Workload: p.ExitNotApplicable},
		SessionNotCreated: run.Dispatch.Resume == nil, Retryable: retryable,
	}
}

func event(run Run, seq uint64, kind p.EventKind) p.Event {
	return p.Event{Execution: run.Dispatch.Execution, CommandID: run.Dispatch.CommandID, InstanceID: "instance-" + run.ID, Seq: seq, OccurredAt: time.Unix(1700000000, int64(seq)).UTC(), Kind: kind}
}

func terminal(run Run, seq uint64, state p.TerminalState) p.Result {
	value := p.Result{Execution: run.Dispatch.Execution, CommandID: run.Dispatch.CommandID, InstanceID: "instance-" + run.ID, Seq: seq, OccurredAt: time.Unix(1700000000, int64(seq)).UTC(), State: state}
	if state == p.Failed {
		value.Failure = &p.Failure{Code: "native_failed", Message: "native execution failed"}
	}
	if state == p.Completed {
		value.Output = "处理完成"
	}
	return value
}

func accept(t *testing.T, s *projectFixture, id string, message p.Message) {
	t.Helper()
	if err := s.AcceptExecutionFact(t.Context(), id, message); err != nil {
		t.Fatal(err)
	}
}

func TestClaimIsAtomicAcrossProjectsAndRespectsExecutionCapacity(t *testing.T) {
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	first := executionThread(t, s, project, "first")
	other, err := s.CreateProject(t.Context(), ProjectInput{Name: "B", Path: "/repo"})
	if err != nil {
		t.Fatal(err)
	}
	executionThread(t, s, other, "second")
	const attempts = 12
	var wg sync.WaitGroup
	runs := make(chan *Run, attempts)
	errors := make(chan error, attempts)
	for range attempts {
		wg.Add(1)
		go func() {
			defer wg.Done()
			run, err := s.ClaimNextRun(t.Context(), registration.MaxConcurrent, registration.Engines)
			runs <- run
			errors <- err
		}()
	}
	wg.Wait()
	close(runs)
	close(errors)
	for err := range errors {
		if err != nil {
			t.Fatal(err)
		}
	}
	count := 0
	for run := range runs {
		if run != nil {
			count++
			if run.ThreadID != first.Thread.ID {
				t.Fatal(run)
			}
		}
	}
	if count != 1 {
		t.Fatal("capacity overcommitted", count)
	}
	registration.MaxConcurrent = 2
	second := claim(t, s, registration)
	if second.Dispatch.Execution.ProjectID != other.ID {
		t.Fatal("new capacity was not used by the other project", second)
	}
}

func TestClaimRequiresReadyWorkspaceAndRegisteredEngine(t *testing.T) {
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail, err := s.CreateThread(t.Context(), CreateThreadInput{ClientID: "not-ready", Title: "title", ProjectID: project.ID, Mention: registeredMention(t, s, "helper"), Body: "work"})
	if err != nil {
		t.Fatal(err)
	}
	if run, err := s.ClaimNextRun(t.Context(), registration.MaxConcurrent, registration.Engines); err != nil || run != nil {
		t.Fatal("workspace not ready", run, err)
	}
	request := pendingTestWorkspace(t, s, detail)
	s.MarkWorkspaceDispatched(t.Context(), request)
	if err := s.AcceptWorkspaceResult(t.Context(), "ready", workspaceResult(request, "ready")); err != nil {
		t.Fatal(err)
	}
	registration.Engines[0].Available = false
	if run, err := s.ClaimNextRun(t.Context(), registration.MaxConcurrent, registration.Engines); err != nil || run != nil {
		t.Fatal("engine unavailable", run, err)
	}
	registration.Engines[0].Available = true
	run := claim(t, s, registration)
	if run.Dispatch.Execution.AgentID != detail.ThreadAgents[0].ID || run.Dispatch.Execution.SessionID != detail.ThreadAgents[0].SessionID || run.Dispatch.Workspace.ID != detail.Workspace.ID || run.Dispatch.Config.Model != "model-one" {
		t.Fatal(run)
	}
}

func TestFrozenBackgroundAndNativeSessionBindingSurviveRestart(t *testing.T) {
	filename := filepath.Join(t.TempDir(), "execution.db")
	s := testStore(t, filename)
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	ordinary, err := s.CreatePost(t.Context(), detail.Thread.ID, CreatePostInput{ClientID: "ordinary", Body: "排队期间补充背景"})
	if err != nil {
		t.Fatal(err)
	}
	run := claim(t, s, registration)
	initial := inspectWorkerPrompt(t, run.Dispatch.Input)
	if initial.Trigger.ID != detail.Posts[0].ID || len(initial.Posts) != 0 || !strings.Contains(initial.Metadata, `"workingDirectory":"/repo/.amadeus/`) {
		t.Fatal(initial)
	}
	late, err := s.CreatePost(t.Context(), detail.Thread.ID, CreatePostInput{ClientID: "late", Body: "启动后补充"})
	if err != nil {
		t.Fatal(err)
	}
	loaded, _ := s.Run(t.Context(), run.ID)
	if loaded.Dispatch.Input != run.Dispatch.Input {
		t.Fatal("frozen input changed")
	}
	sent(t, s, run)
	opened := event(run, 1, p.SessionOpened)
	opened.Handle = &p.SessionHandle{EngineID: "fake", SessionID: run.Dispatch.Execution.SessionID, NativeID: "native-one", Metadata: map[string]string{"cwd": "original"}}
	accept(t, s, "opened", opened)
	started := event(run, 2, p.ActivityStarted)
	accept(t, s, "started", started)
	failed := terminal(run, 3, p.Failed)
	failed.Stop = provenStop()
	accept(t, s, "failed", failed)
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = testStore(t, filename)
	continued, err := s.CreatePost(t.Context(), detail.Thread.ID, CreatePostInput{ClientID: "continue", Mention: threadAgentMention(detail.ThreadAgents[0].ID), Body: "继续"})
	if err != nil {
		t.Fatal(err)
	}
	next := claim(t, s, registration)
	if next.Dispatch.Resume == nil || next.Dispatch.Resume.NativeID != "native-one" || next.Dispatch.Execution.SessionID != run.Dispatch.Execution.SessionID {
		t.Fatal(next)
	}
	resumed := inspectWorkerPrompt(t, next.Dispatch.Input)
	if resumed.Trigger.ID != continued.ID || len(resumed.Posts) != 2 || resumed.Posts[0].ID != ordinary.ID || resumed.Posts[1].ID != late.ID {
		t.Fatal("resume must include both Posts that were previously omitted", resumed)
	}
	if next.Dispatch.CommandID == run.Dispatch.CommandID || next.Dispatch.Execution.ActivityID == run.Dispatch.Execution.ActivityID {
		t.Fatal("input identity reused")
	}
}

func TestPublishedResultStillWaitsForCleanupBeforeNextWork(t *testing.T) {
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	nextPost, err := s.CreatePost(t.Context(), detail.Thread.ID, CreatePostInput{ClientID: "queued", Mention: registeredMention(t, s, "helper"), Body: "next"})
	if err != nil {
		t.Fatal(err)
	}
	run := claim(t, s, registration)
	sent(t, s, run)
	result := terminal(run, 4, p.Completed)
	accept(t, s, "result", result)
	loaded, _ := s.Run(t.Context(), run.ID)
	if loaded.FinalPostID == "" || !loaded.CapacityHeld || !loaded.ThreadHeld {
		t.Fatal(loaded)
	}
	if next, err := s.ClaimNextRun(t.Context(), registration.MaxConcurrent, registration.Engines); err != nil || next != nil {
		t.Fatal("unproven cleanup released Thread", next, err)
	}
	stop := event(run, 5, p.StopReported)
	stop.Stop = provenStop()
	accept(t, s, "stop", stop)
	loaded, _ = s.Run(t.Context(), run.ID)
	if loaded.CapacityHeld || loaded.ThreadHeld || loaded.State != "completed" {
		t.Fatal(loaded)
	}
	next := claim(t, s, registration)
	if next.WorkID != nextPost.Work.ID {
		t.Fatal("queue order changed", next)
	}
	thread, _ := s.Thread(t.Context(), detail.Thread.ID)
	if len(thread.Posts) != 3 || thread.Posts[0].Work.State != "completed" || thread.Posts[2].Author.ID != run.Dispatch.Execution.AgentID {
		t.Fatal(thread)
	}
}

func TestExecutionFactsDeduplicateSemanticsAndRejectConflictingIdentity(t *testing.T) {
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	admitted := p.Receipt{Execution: run.Dispatch.Execution, CommandID: run.Dispatch.CommandID, Admission: p.Admitted}
	accept(t, s, "receipt-one", admitted)
	admitted.InstanceID = "instance-" + run.ID
	accept(t, s, "receipt-two", admitted)
	accept(t, s, "receipt-copy", admitted)
	unknown := p.Receipt{Execution: run.Dispatch.Execution, CommandID: run.Dispatch.CommandID, Admission: p.Unknown, Failure: &p.Failure{Code: "submission_unknown", Message: "not known"}}
	accept(t, s, "unknown", unknown)
	unknown.Failure = &p.Failure{Code: "stream_closed", Message: "still not known"}
	accept(t, s, "unknown-later", unknown)
	started := event(run, 2, p.ActivityStarted)
	accept(t, s, "started", started)
	accept(t, s, "started-copy", started)
	requireCode(t, s.AcceptExecutionFact(t.Context(), "receipt-one", started), "conflict")
	wrong := started
	wrong.Kind = p.MessageText
	wrong.Text = "changed"
	requireCode(t, s.AcceptExecutionFact(t.Context(), "conflict", wrong), "conflict")
	accepted := p.Receipt{Execution: run.Dispatch.Execution, CommandID: run.Dispatch.CommandID, Admission: p.Accepted, InstanceID: started.InstanceID}
	accept(t, s, "accepted", accepted)
	loaded, _ := s.Run(t.Context(), run.ID)
	if loaded.State != "running" || !loaded.InputAccepted {
		t.Fatal("late receipt regressed activity", loaded)
	}
	wrong = event(run, 3, p.MessageText)
	wrong.Text = "foreign"
	wrong.Execution.ActivityID = "other"
	requireCode(t, s.AcceptExecutionFact(t.Context(), "foreign", wrong), "conflict")
}

func TestResultBeforeOldEventsKeepsCursorAndCleanupEvidence(t *testing.T) {
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	stop := event(run, 5, p.StopReported)
	stop.Stop = provenStop()
	accept(t, s, "stop", stop)
	result := terminal(run, 4, p.Completed)
	accept(t, s, "result", result)
	opened := event(run, 1, p.SessionOpened)
	opened.Handle = &p.SessionHandle{EngineID: "fake", SessionID: run.Dispatch.Execution.SessionID, NativeID: "native"}
	accept(t, s, "old-open", opened)
	message := event(run, 2, p.MessageText)
	message.Text = "older text"
	accept(t, s, "old-text", message)
	oldStop := event(run, 3, p.StopReported)
	oldStop.Stop = &p.StopEvidence{Mode: p.InterruptProcess, Root: p.ExitUnproven, Workload: p.ExitUnproven}
	accept(t, s, "old-stop", oldStop)
	loaded, _ := s.Run(t.Context(), run.ID)
	session, _ := s.Session(t.Context(), detail.ThreadAgents[0].SessionID)
	if loaded.CapacityHeld || loaded.CleanupSeq != 5 || session.Handle == nil || session.LastPostSequence != 1 {
		t.Fatal(loaded, session)
	}
	opened.Seq = 6
	opened.Handle = &p.SessionHandle{EngineID: "fake", SessionID: session.ID, NativeID: "other"}
	requireCode(t, s.AcceptExecutionFact(t.Context(), "replacement", opened), "conflict")
}

func TestUnsubmittedCancelDoesNotAdvanceBackgroundAndLostHandleCannotBeReplaced(t *testing.T) {
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	cancelled := terminal(run, 1, p.Cancelled)
	cancelled.Stop = provenStop()
	accept(t, s, "cancel", cancelled)
	session, _ := s.Session(t.Context(), run.Dispatch.Execution.SessionID)
	if session.LastPostSequence != 0 {
		t.Fatal("unsubmitted cancellation skipped background", session)
	}
	_, err := s.CreatePost(t.Context(), detail.Thread.ID, CreatePostInput{ClientID: "continue", Mention: threadAgentMention(detail.ThreadAgents[0].ID), Body: "继续"})
	if err != nil {
		t.Fatal(err)
	}
	if next, err := s.ClaimNextRun(t.Context(), registration.MaxConcurrent, registration.Engines); err != nil || next != nil {
		t.Fatal("lost handle silently replaced", next, err)
	}
	loaded, _ := s.Thread(t.Context(), detail.Thread.ID)
	if loaded.Posts[1].Work.State != "failed" || loaded.Posts[1].Work.Failure.Code != "session_unavailable" {
		t.Fatal(loaded)
	}
}

func TestFactTransactionFailureAndExecutorRestartKeepOwnership(t *testing.T) {
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	if _, err := s.db.Exec("create trigger reject_run before update on execution_run begin select raise(abort,'injected'); end"); err != nil {
		t.Fatal(err)
	}
	result := terminal(run, 1, p.Completed)
	if err := s.AcceptExecutionFact(t.Context(), "result", result); err == nil {
		t.Fatal("failed result write accepted")
	}
	var count int
	if err := s.db.QueryRow("select count(*) from execution_fact").Scan(&count); err != nil || count != 0 {
		t.Fatal("fact committed before Run", count, err)
	}
	s.db.Exec("drop trigger reject_run")
	if err := s.MarkExecutionsUncertain(t.Context()); err != nil {
		t.Fatal(err)
	}
	loaded, _ := s.Run(t.Context(), run.ID)
	if loaded.State != "unknown" || !loaded.CapacityHeld || !loaded.ThreadHeld {
		t.Fatal(loaded)
	}
	if next, err := s.ClaimNextRun(t.Context(), registration.MaxConcurrent, registration.Engines); err != nil || next != nil {
		t.Fatal("unknown work repeated", next, err)
	}
	accept(t, s, "result", result)
}

func TestHugeInputFailsBeforeDispatchAndDoesNotConsumeCapacity(t *testing.T) {
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThreadWithBody(t, s, project, "first", strings.Repeat("x", 4<<20))
	if run, err := s.ClaimNextRun(t.Context(), registration.MaxConcurrent, registration.Engines); err != nil || run != nil {
		t.Fatal(run, err)
	}
	loaded, _ := s.Thread(t.Context(), detail.Thread.ID)
	if loaded.Posts[0].Work.Failure == nil || loaded.Posts[0].Work.Failure.Code != "input_too_large" {
		t.Fatal(loaded.Posts[0].Work)
	}
	pending, err := s.PendingRuns(t.Context())
	if err != nil || len(pending) != 0 {
		t.Fatal(pending, err)
	}
}

func TestClaimMeasuresEngineInputBeforeJSONEncoding(t *testing.T) {
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	body := strings.Repeat("\\", 3<<20)
	executionThreadWithBody(t, s, project, "first", body)
	run := claim(t, s, registration)
	if !strings.Contains(run.Dispatch.Input, body) {
		t.Fatal("dispatch lost the trigger text")
	}
}

func TestClaimRollbackAndEarliestQueuedWork(t *testing.T) {
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	post, err := s.CreatePost(t.Context(), detail.Thread.ID, CreatePostInput{ClientID: "next", Mention: registeredMention(t, s, "helper"), Body: "another Thread Agent"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Exec("create trigger reject_run_insert before insert on execution_run begin select raise(abort,'injected'); end"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ClaimNextRun(t.Context(), registration.MaxConcurrent, registration.Engines); err == nil {
		t.Fatal("claim persistence failure ignored")
	}
	loaded, _ := s.Thread(t.Context(), detail.Thread.ID)
	if loaded.Posts[0].Work.State != "queued" {
		t.Fatal("partial claim committed", loaded)
	}
	if _, err := s.db.Exec("drop trigger reject_run_insert"); err != nil {
		t.Fatal(err)
	}
	first := claim(t, s, registration)
	if first.WorkID != detail.Posts[0].Work.ID {
		t.Fatal("queue head skipped", first)
	}
	sent(t, s, first)
	failed := terminal(first, 1, p.Failed)
	failed.Stop = provenStop()
	accept(t, s, "failed", failed)
	next := claim(t, s, registration)
	if next.WorkID != post.Work.ID || next.Dispatch.Execution.SessionID == first.Dispatch.Execution.SessionID {
		t.Fatal(next)
	}
}

func TestNativeHandleMetadataCannotChangeAndLowSequenceCanAddHandle(t *testing.T) {
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	opened := event(run, 1, p.SessionOpened)
	opened.Handle = &p.SessionHandle{EngineID: "fake", SessionID: run.Dispatch.Execution.SessionID, NativeID: "native", Metadata: map[string]string{"cwd": "recorded"}}
	accept(t, s, "handle", opened)
	changed := opened
	changed.Seq = 2
	changed.Handle = &p.SessionHandle{EngineID: "fake", SessionID: run.Dispatch.Execution.SessionID, NativeID: "native", Metadata: map[string]string{"cwd": "redirected"}}
	requireCode(t, s.AcceptExecutionFact(t.Context(), "redirect", changed), "conflict")
}

func TestRejectedUnstartedInputCanWaitButCannotLaterBecomeAccepted(t *testing.T) {
	ctx := t.Context()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	rejected := refusedBeforeConstruction(run, "capacity", "no capacity", true)
	accept(t, s, "rejected", rejected)
	loaded, _ := s.Run(ctx, run.ID)
	thread, _ := s.Thread(ctx, detail.Thread.ID)
	if loaded.CapacityHeld || loaded.ThreadHeld || !loaded.Retryable || thread.Posts[0].Work.State != "queued" {
		t.Fatal(loaded, thread)
	}
	late := p.Receipt{Execution: run.Dispatch.Execution, CommandID: run.Dispatch.CommandID, InstanceID: "instance-" + run.ID, Admission: p.Accepted}
	requireCode(t, s.AcceptExecutionFact(ctx, "late-receipt", late), "conflict")
	requireCode(t, s.AcceptExecutionFact(ctx, "late-start", event(run, 1, p.ActivityStarted)), "conflict")
	requireCode(t, s.AcceptExecutionFact(ctx, "late-result", terminal(run, 2, p.Completed)), "conflict")
	next := claim(t, s, registration)
	if next.WorkID != run.WorkID || next.ID == run.ID {
		t.Fatal(next)
	}
}

func TestRejectedOpeningWithUnprovenCleanupDoesNotReleaseResources(t *testing.T) {
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	failed := p.Receipt{Execution: run.Dispatch.Execution, CommandID: run.Dispatch.CommandID, Admission: p.Rejected, Failure: &p.Failure{Code: "engine_open", Message: "open failed"}}
	accept(t, s, "rejected", failed)
	loaded, _ := s.Run(t.Context(), run.ID)
	session, _ := s.Session(t.Context(), run.Dispatch.Execution.SessionID)
	if !loaded.CapacityHeld || !loaded.ThreadHeld || !session.MayExist {
		t.Fatal("missing instance treated as no side effects", loaded, session)
	}
}

func TestLateUnknownReceiptCannotRegressStartedInput(t *testing.T) {
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	accept(t, s, "started", event(run, 1, p.ActivityStarted))
	accept(t, s, "acceptance-unknown", p.Receipt{Execution: run.Dispatch.Execution, CommandID: run.Dispatch.CommandID, Admission: p.Unknown, Failure: &p.Failure{Code: "native_acceptance_unknown", Message: "receipt lost"}})
	accept(t, s, "accepted", p.Receipt{Execution: run.Dispatch.Execution, CommandID: run.Dispatch.CommandID, InstanceID: "instance-" + run.ID, Admission: p.Accepted})
	loaded, _ := s.Run(t.Context(), run.ID)
	thread, _ := s.Thread(t.Context(), detail.Thread.ID)
	if loaded.State != "running" || !loaded.Started || !loaded.InputAccepted || thread.Posts[0].Work.State != "running" {
		t.Fatal("late admission evidence regressed running", loaded, thread)
	}
}

func TestDisconnectCannotBeResolvedByBufferedAcceptanceFacts(t *testing.T) {
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	if err := s.MarkExecutionsUncertain(t.Context()); err != nil {
		t.Fatal(err)
	}
	accept(t, s, "buffered-start", event(run, 1, p.ActivityStarted))
	accept(t, s, "buffered-accepted", p.Receipt{Execution: run.Dispatch.Execution, CommandID: run.Dispatch.CommandID, InstanceID: "instance-" + run.ID, Admission: p.Accepted})
	loaded, _ := s.Run(t.Context(), run.ID)
	thread, _ := s.Thread(t.Context(), detail.Thread.ID)
	if loaded.State != "unknown" || !loaded.NeedsReconcile || thread.Posts[0].Work.State != "unknown" || !loaded.CapacityHeld || !loaded.ThreadHeld {
		t.Fatal("buffered fact resolved uncertain execution", loaded, thread)
	}
	result := terminal(run, 2, p.Completed)
	result.Stop = provenStop()
	accept(t, s, "complete", result)
	loaded, _ = s.Run(t.Context(), run.ID)
	if loaded.NeedsReconcile || loaded.State != "completed" || loaded.CapacityHeld || loaded.ThreadHeld {
		t.Fatal(loaded)
	}
}
