package project

import (
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func final(run Run, body string) p.Result {
	result := terminal(run, 3, p.Completed)
	result.Output = body
	result.Handle = &p.SessionHandle{EngineID: run.Dispatch.Config.EngineID, SessionID: run.Dispatch.Execution.SessionID, NativeID: "native-" + run.Dispatch.Execution.SessionID}
	return result
}

func TestFinalReplyAndNextWorkAreOneDurablePublication(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	queued, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "queued", Mention: registeredMention(t, s, "helper"), Body: "用户先排队"})
	if err != nil {
		t.Fatal(err)
	}
	run := claim(t, s, registration)
	sent(t, s, run)
	result := final(run, "@helper 为这项工作邀请新的 Thread Agent")
	accept(t, s, "result", result)
	accept(t, s, "result-copy", result)
	thread, _ := s.Thread(ctx, detail.Thread.ID)
	if len(thread.Posts) != 3 || len(thread.ThreadAgents) != 3 || thread.Posts[2].Author.ID != detail.ThreadAgents[0].ID || thread.Posts[2].Work.Sequence != 3 {
		t.Fatal(thread)
	}
	loaded, _ := s.Run(ctx, run.ID)
	if loaded.FinalPostID != thread.Posts[2].ID || !loaded.ThreadHeld || loaded.PublicationFailure != nil {
		t.Fatal(loaded)
	}
	stop := event(run, 4, p.StopReported)
	stop.Stop = provenStop()
	accept(t, s, "stop", stop)
	next := claim(t, s, registration)
	if next.WorkID != queued.Work.ID {
		t.Fatal("Agent handoff skipped older input", next)
	}
}

func TestInvalidFinalReplyCreatesSameWorkCorrectionAndNoPost(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	queued, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "later", Mention: registeredMention(t, s, "helper"), Body: "后面的工作"})
	if err != nil {
		t.Fatal(err)
	}
	run := claim(t, s, registration)
	sent(t, s, run)
	bad := final(run, "@helper @helper")
	accept(t, s, "bad", bad)
	accept(t, s, "bad-copy", bad)
	thread, _ := s.Thread(ctx, detail.Thread.ID)
	if len(thread.Posts) != 2 || len(thread.ThreadAgents) != 2 || thread.Posts[0].Work.State != "correcting" {
		t.Fatal("rejection created side effects", thread)
	}
	if next, err := s.ClaimNextRun(ctx, registration.MaxConcurrent, registration.Engines); err != nil || next != nil {
		t.Fatal("started correction before cleanup", next, err)
	}
	stop := event(run, 4, p.StopReported)
	stop.Stop = provenStop()
	accept(t, s, "stop", stop)
	for attempt := 0; attempt < 3; attempt++ {
		fix := claim(t, s, registration)
		if fix.FeedbackFor != run.ID || fix.WorkID != run.WorkID || fix.Dispatch.Execution.AgentID != run.Dispatch.Execution.AgentID || fix.Dispatch.Resume == nil || fix.Dispatch.Resume.NativeID != bad.Handle.NativeID || !strings.Contains(fix.Dispatch.Input, `"publicationError"`) {
			t.Fatal(fix)
		}
		sent(t, s, fix)
		bad = final(fix, "@missing")
		bad.Stop = provenStop()
		accept(t, s, "bad-"+fix.ID, bad)
		run = fix
	}
	fix := claim(t, s, registration)
	sent(t, s, fix)
	good := final(fix, "已修正，工作完成。")
	good.Stop = provenStop()
	accept(t, s, "good", good)
	thread, _ = s.Thread(ctx, detail.Thread.ID)
	if len(thread.Posts) != 3 || thread.Posts[0].Work.State != "completed" || thread.Posts[0].Work.PendingFeedbackFor != "" || thread.Posts[2].Author.ID != detail.ThreadAgents[0].ID {
		t.Fatal(thread)
	}
	next := claim(t, s, registration)
	if next.WorkID != queued.Work.ID {
		t.Fatal(next)
	}
}

func TestFinalPostDatabaseFailureLeavesFactRetryable(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	if _, err := s.db.Exec("create trigger reject_final_post before insert on post begin select raise(abort,'injected'); end"); err != nil {
		t.Fatal(err)
	}
	result := final(run, "完整结果")
	if err := s.AcceptExecutionFact(ctx, "result", result); err == nil {
		t.Fatal("publication write failure accepted")
	}
	loaded, _ := s.Run(ctx, run.ID)
	thread, _ := s.Thread(ctx, detail.Thread.ID)
	if loaded.Result != nil || loaded.FinalPostID != "" || len(thread.Posts) != 1 {
		t.Fatal(loaded, thread)
	}
	if _, err := s.db.Exec("drop trigger reject_final_post"); err != nil {
		t.Fatal(err)
	}
	accept(t, s, "result", result)
	thread, _ = s.Thread(ctx, detail.Thread.ID)
	if len(thread.Posts) != 2 {
		t.Fatal(thread)
	}
}

func TestPublicationFeedbackWriteFailureRollsBackResult(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	if _, err := s.db.Exec("create trigger reject_feedback before update on work begin select raise(abort,'injected'); end"); err != nil {
		t.Fatal(err)
	}
	result := final(run, "@unknown")
	result.Stop = provenStop()
	if err := s.AcceptExecutionFact(ctx, "feedback-result", result); err == nil {
		t.Fatal("feedback write failure accepted")
	}
	loaded, _ := s.Run(ctx, run.ID)
	thread, _ := s.Thread(ctx, detail.Thread.ID)
	var messages int
	if err := s.db.QueryRow("select count(*) from execution_message where message_id='feedback-result'").Scan(&messages); err != nil {
		t.Fatal(err)
	}
	if loaded.Result != nil || loaded.PublicationFailure != nil || !loaded.CapacityHeld || !loaded.ThreadHeld || thread.Posts[0].Work.PendingFeedbackFor != "" || thread.Posts[0].Work.State != "dispatching" || messages != 0 {
		t.Fatal("partially committed feedback", loaded, thread, messages)
	}
	if _, err := s.db.Exec("drop trigger reject_feedback"); err != nil {
		t.Fatal(err)
	}
	accept(t, s, "feedback-result", result)
	loaded, _ = s.Run(ctx, run.ID)
	thread, _ = s.Thread(ctx, detail.Thread.ID)
	if loaded.PublicationFailure == nil || thread.Posts[0].Work.PendingFeedbackFor != run.ID || thread.Posts[0].Work.State != "correcting" || len(thread.Posts) != 1 {
		t.Fatal(loaded, thread)
	}
}

func TestCorrectionClaimFailureKeepsOriginalThreadOwner(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	result := final(run, "@unknown")
	result.Stop = provenStop()
	accept(t, s, "result", result)
	if _, err := s.db.Exec("create trigger reject_correction before insert on execution_run begin select raise(abort,'injected'); end"); err != nil {
		t.Fatal(err)
	}
	if next, err := s.ClaimNextRun(ctx, registration.MaxConcurrent, registration.Engines); err == nil || next != nil {
		t.Fatal("correction insertion failure accepted", next, err)
	}
	loaded, _ := s.Run(ctx, run.ID)
	thread, _ := s.Thread(ctx, detail.Thread.ID)
	var runs int
	if err := s.db.QueryRow("select count(*) from execution_run where work_id=?", run.WorkID).Scan(&runs); err != nil {
		t.Fatal(err)
	}
	if !loaded.ThreadHeld || loaded.CapacityHeld || runs != 1 || thread.Posts[0].Work.PendingFeedbackFor != run.ID || thread.Posts[0].Work.State != "correcting" {
		t.Fatal("claim lost original owner or feedback", loaded, thread, runs)
	}
	if _, err := s.db.Exec("drop trigger reject_correction"); err != nil {
		t.Fatal(err)
	}
	fix := claim(t, s, registration)
	loaded, _ = s.Run(ctx, run.ID)
	if loaded.ThreadHeld || !fix.ThreadHeld || fix.FeedbackFor != run.ID {
		t.Fatal("owner transfer failed", loaded, fix)
	}
	if next, err := s.ClaimNextRun(ctx, registration.MaxConcurrent, registration.Engines); err != nil || next != nil {
		t.Fatal("correction claimed twice", next, err)
	}
}

func TestUnadmittedAndCapacityRetryKeepPublicationFeedback(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	result := final(run, "@unknown")
	result.Stop = provenStop()
	accept(t, s, "result", result)
	fix := claim(t, s, registration)
	sent(t, s, fix)
	if err := s.RecoverLocalRuns(ctx); err != nil {
		t.Fatal(err)
	}
	thread, _ := s.Thread(ctx, detail.Thread.ID)
	recovered, err := s.Run(ctx, fix.ID)
	if err != nil || recovered.Sent || recovered.CapacityHeld || !recovered.ThreadHeld ||
		thread.Posts[0].Work.State != "correcting" || thread.Posts[0].Work.PendingFeedbackFor != run.ID {
		t.Fatal(recovered, thread, err)
	}
	retry := claim(t, s, registration)
	if retry.ID == fix.ID || retry.FeedbackFor != run.ID || !strings.Contains(retry.Dispatch.Input, `"publicationError"`) ||
		!reflect.DeepEqual(retry.Dispatch.Resume, result.Handle) {
		t.Fatal(retry)
	}
	sent(t, s, retry)
	rejected := refusedBeforeConstruction(retry, "capacity", "no capacity", true)
	accept(t, s, "capacity", rejected)
	newRetry := claim(t, s, registration)
	rejected.Failure = &p.Failure{Code: "capacity", Message: "late repeated capacity report"}
	accept(t, s, "late-capacity", rejected)
	thread, _ = s.Thread(ctx, detail.Thread.ID)
	newState, _ := s.Run(ctx, newRetry.ID)
	if thread.Posts[0].Work.State != "dispatching" || !newState.ThreadHeld {
		t.Fatal("old rejection reclaimed Thread", thread, newState)
	}
	if newRetry.FeedbackFor != run.ID || newRetry.WorkID != run.WorkID {
		t.Fatal("capacity retry lost correction", newRetry)
	}
	// An old receipt must not restore the superseded correction Work state.
	late := p.Receipt{Execution: run.Dispatch.Execution, CommandID: run.Dispatch.CommandID, Admission: p.Admitted}
	accept(t, s, "late", late)
	thread, _ = s.Thread(ctx, detail.Thread.ID)
	if thread.Posts[0].Work.State != "dispatching" {
		t.Fatal(thread)
	}
}

func TestRestartAndDuplicateOutputDoNotRepeatFinalPost(t *testing.T) {
	ctx := testUserContext()
	filename := filepath.Join(t.TempDir(), "publish.db")
	s := testStore(t, filename)
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	result := final(run, "完整结果")
	result.Stop = provenStop()
	accept(t, s, "result", result)
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = testStore(t, filename)
	observation := observationFor(run, "completed", result.Seq)
	observation.Result = &result
	if err := s.ApplyObservations(ctx, []p.Observation{observation}); err != nil {
		t.Fatal(err)
	}
	accept(t, s, "direct-copy", result)
	thread, _ := s.Thread(ctx, detail.Thread.ID)
	if len(thread.Posts) != 2 || thread.Posts[0].Work.State != "completed" {
		t.Fatal(thread)
	}
	_, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "continue", Mention: threadAgentMention(detail.ThreadAgents[0].ID), Body: "继续"})
	if err != nil {
		t.Fatal(err)
	}
	next := claim(t, s, registration)
	sent(t, s, next)
	same := final(next, "完整结果")
	same.Stop = provenStop()
	accept(t, s, "same-body", same)
	thread, _ = s.Thread(ctx, detail.Thread.ID)
	if len(thread.Posts) != 4 || thread.Posts[1].ID == thread.Posts[3].ID {
		t.Fatal("equal body was deduplicated across Runs", thread)
	}
}

func TestMissingReplyAndUnrecoverableCorrectionDoNotHangThread(t *testing.T) {
	for _, body := range []string{"", "@unknown"} {
		t.Run(body, func(t *testing.T) {
			ctx := testUserContext()
			s := testStore(t, ":memory:")
			project, registration := executionProject(t, s)
			detail := executionThread(t, s, project, "first")
			run := claim(t, s, registration)
			sent(t, s, run)
			result := terminal(run, 2, p.Completed)
			result.Output = body
			accept(t, s, "result", result)
			if next, err := s.ClaimNextRun(ctx, registration.MaxConcurrent, registration.Engines); err != nil || next != nil {
				t.Fatal(next, err)
			}
			stop := event(run, 3, p.StopReported)
			stop.Stop = provenStop()
			accept(t, s, "stop", stop)
			if next, err := s.ClaimNextRun(ctx, registration.MaxConcurrent, registration.Engines); err != nil || next != nil {
				t.Fatal(next, err)
			}
			thread, _ := s.Thread(ctx, detail.Thread.ID)
			loaded, _ := s.Run(ctx, run.ID)
			if len(thread.Posts) != 1 || thread.Posts[0].Work.State != "failed" || thread.Posts[0].Work.PendingFeedbackFor != "" || loaded.ThreadHeld {
				t.Fatal(thread, loaded)
			}
			late := p.Receipt{Execution: run.Dispatch.Execution, CommandID: run.Dispatch.CommandID, Admission: p.Admitted}
			accept(t, s, "late", late)
			thread, _ = s.Thread(ctx, detail.Thread.ID)
			if thread.Posts[0].Work.State != "failed" {
				t.Fatal("late receipt revived unrecoverable Work", thread)
			}
		})
	}
}
