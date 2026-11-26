package project

import (
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func TestRejectedInputReportsFailureAndWaitsForRelease(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	instance := "instance-" + run.ID
	accept(t, s, "refused-input", p.Receipt{
		CommandID: run.Dispatch.CommandID, Execution: run.Dispatch.Execution, InstanceID: instance,
		Admission: p.Rejected, Phase: p.PhaseSubmit, SessionNotCreated: true,
		Failure: &p.Failure{Code: "session_setup", Message: "private diagnostic", UserMessage: "会话存储配置不可用"},
	})
	view, err := s.Thread(ctx, detail.Thread.ID)
	if err != nil {
		t.Fatal(err)
	}
	work := view.Posts[0].Work
	if work.State != "failed" || !work.CleanupPending || !work.CanStop || work.InputAccepted ||
		work.Diagnostic == nil || work.Diagnostic.Phase != "submit" || work.Diagnostic.Message != "会话存储配置不可用" ||
		work.Failure == nil || work.Failure.Message != work.Diagnostic.Message {
		t.Fatal(work)
	}
	accept(t, s, "cleanup-observed", p.ExecutionIssue{
		CommandID: run.Dispatch.CommandID, Execution: run.Dispatch.Execution, InstanceID: instance, Phase: p.PhaseCleanup,
		Failure: p.Failure{Code: "release_after_rejection", Message: "native workload released"}, Stop: provenStop(),
	})
	stored, _ := s.Run(ctx, run.ID)
	session, _ := s.Session(ctx, run.Dispatch.Execution.SessionID)
	view, _ = s.Thread(ctx, detail.Thread.ID)
	work = view.Posts[0].Work
	if stored.CapacityHeld || stored.ThreadHeld || stored.Failure.Message != "private diagnostic" || session.MayExist ||
		work.State != "failed" || work.CleanupPending || work.CanStop || work.Diagnostic.Message != "会话存储配置不可用" {
		t.Fatal(stored, session, work)
	}
	if _, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "retry", Mention: threadAgentMention(detail.ThreadAgents[0].ID), Body: "Continue"}); err != nil {
		t.Fatal(err)
	}
	next := claim(t, s, registration)
	if next.Dispatch.Execution.SessionID != run.Dispatch.Execution.SessionID || next.Dispatch.Resume != nil {
		t.Fatal(next)
	}
}

func TestObservationIssuePreservesAcceptedInputAndCanRecover(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	instance := "instance-" + run.ID
	accept(t, s, "submit-timeout", p.Receipt{
		CommandID: run.Dispatch.CommandID, Execution: run.Dispatch.Execution, InstanceID: instance,
		Admission: p.Unknown, Phase: p.PhaseSubmit, Failure: &p.Failure{Code: "timeout", Message: "submit timed out"},
	})
	accept(t, s, "late-acceptance", p.Receipt{
		CommandID: run.Dispatch.CommandID, Execution: run.Dispatch.Execution, InstanceID: instance, Admission: p.Accepted,
	})
	accept(t, s, "observe-failed", p.ExecutionIssue{
		CommandID: run.Dispatch.CommandID, Execution: run.Dispatch.Execution, InstanceID: instance, Phase: p.PhaseObserve,
		Failure: p.Failure{Code: "stream_closed", Message: "private stderr"},
	})
	stored, _ := s.Run(ctx, run.ID)
	view, _ := s.Thread(ctx, detail.Thread.ID)
	work := view.Posts[0].Work
	if !stored.InputAccepted || stored.Receipt.Admission != p.Accepted || stored.Issues[p.PhaseSubmit].Code != "timeout" ||
		!work.InputAccepted || work.State != "unknown" || work.Diagnostic == nil || work.Diagnostic.Phase != "observe" ||
		work.Diagnostic.Message == "private stderr" || work.Failure != nil {
		t.Fatal(stored, work)
	}
	accept(t, s, "turn-started", event(run, 1, p.ActivityStarted))
	view, _ = s.Thread(ctx, detail.Thread.ID)
	if view.Posts[0].Work.State != "unknown" {
		t.Fatal("buffered start resolved an observation failure", view.Posts[0].Work)
	}
	if err := s.ApplyObservations(ctx, []p.Observation{{Execution: run.Dispatch.Execution, InstanceID: instance, LastSeq: 1, State: "running"}}); err != nil {
		t.Fatal(err)
	}
	view, _ = s.Thread(ctx, detail.Thread.ID)
	if work := view.Posts[0].Work; work.State != "running" || work.Diagnostic != nil {
		t.Fatal(work)
	}
	result := terminal(run, 2, p.Completed)
	result.Stop = provenStop()
	accept(t, s, "completed", result)
	stored, _ = s.Run(ctx, run.ID)
	view, _ = s.Thread(ctx, detail.Thread.ID)
	if stored.Issues[p.PhaseObserve].Code != "stream_closed" || stored.Receipt.Admission != p.Accepted ||
		view.Posts[0].Work.State != "completed" || len(view.Posts) != 2 {
		t.Fatal(stored, view.Posts)
	}
}

func TestConfirmedReleaseWithoutTerminalSettlesAttemptWithoutInventingResult(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	issue := p.ExecutionIssue{
		CommandID: run.Dispatch.CommandID, Execution: run.Dispatch.Execution, InstanceID: "instance-" + run.ID, Phase: p.PhaseCleanup,
		Failure: p.Failure{Code: "result_unconfirmed", Message: "workload stopped without a terminal"}, Stop: provenStop(),
	}
	accept(t, s, "confirmed-release", issue)
	accept(t, s, "duplicate-release", issue)
	stored, _ := s.Run(ctx, run.ID)
	view, _ := s.Thread(ctx, detail.Thread.ID)
	work := view.Posts[0].Work
	if stored.CapacityHeld || stored.ThreadHeld || stored.Result != nil || stored.InputAccepted || stored.NeedsReconcile ||
		work.State != "interrupted" || work.CanStop || work.CleanupPending || len(view.Posts) != 1 {
		t.Fatal(stored, work)
	}
	next, err := s.ClaimNextRun(ctx, registration.MaxConcurrent, registration.Engines)
	if err != nil || next != nil {
		t.Fatal("interrupted input was retried", next, err)
	}
}
