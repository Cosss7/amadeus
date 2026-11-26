package project

import (
	"path/filepath"
	"reflect"
	"sync"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func stopWork(t *testing.T, s *projectFixture, run Run) WorkStop {
	t.Helper()
	work, err := s.StopWork(testUserContext(), run.ThreadID, run.WorkID)
	if err != nil || work.StopID == "" || work.CanStop {
		t.Fatal(work, err)
	}
	stop, err := one[WorkStop](testUserContext(), s.db, "select body from work_stop where id=?", work.StopID)
	if err != nil {
		t.Fatal(err)
	}
	return stop
}

func sendStop(t *testing.T, s *projectFixture, stop WorkStop) {
	t.Helper()
	if ready, err := s.MarkStopDispatched(testUserContext(), stop.ID); err != nil || !ready {
		t.Fatal(ready, err)
	}
}

func stopReceipt(stop WorkStop, proof *p.StopEvidence) p.Receipt {
	instance := stop.Request.InstanceID
	if instance == "" {
		instance = "instance-" + stop.RunID
	}
	return p.Receipt{CommandID: stop.ID, Execution: stop.Request.Execution, InstanceID: instance, Admission: p.Accepted, Stop: proof}
}

func TestWorkspaceStopWaitsForInstanceReleaseBeforeDispatchingNextWork(t *testing.T) {
	for _, source := range []string{"native-result", "stop-receipt"} {
		t.Run(source, func(t *testing.T) {
			ctx := testUserContext()
			s := testStore(t, ":memory:")
			project, registration := executionProject(t, s)
			registration.MaxConcurrent = 2
			thread := executionThread(t, s, project, "first")
			queued, err := s.CreatePost(ctx, thread.Thread.ID, CreatePostInput{ClientID: "queued", Body: "下一项", Mention: registeredMention(t, s, "helper")})
			if err != nil {
				t.Fatal(err)
			}
			run := claim(t, s, registration)
			sent(t, s, run)
			turn := p.StopEvidence{Mode: p.InterruptTurn, ActivityStopped: true, SessionUsable: true, Root: p.ExitLive, Workload: p.ExitExited}
			var stop WorkStop
			if source == "native-result" {
				result := terminal(run, 1, p.Cancelled)
				result.Stop = &turn
				accept(t, s, "cancelled", result)
			} else {
				stop = stopWork(t, s, run)
				sendStop(t, s, stop)
				accept(t, s, "turn-stopped", stopReceipt(stop, &turn))
			}
			assertHeld := func() {
				t.Helper()
				current, err := s.Run(ctx, run.ID)
				if err != nil || !current.CapacityHeld || !current.ThreadHeld {
					t.Fatal("turn stop released the workspace before its instance exited", current, err)
				}
				if next, err := s.ClaimNextRun(ctx, registration.MaxConcurrent, registration.Engines); err != nil || next != nil {
					t.Fatal("next work was dispatched before instance release", next, err)
				}
			}
			assertHeld()
			lateTurn := turn
			lateTurn.SessionUsable = false
			cleanup := event(run, 2, p.StopReported)
			cleanup.Stop = &lateTurn
			accept(t, s, "root-still-live", cleanup)
			assertHeld()

			if source == "native-result" {
				cleanup.Seq, cleanup.Stop = 3, provenStop()
				accept(t, s, "instance-released", cleanup)
			} else {
				accept(t, s, "instance-released", stopReceipt(stop, provenStop()))
			}
			cleanup.Seq, cleanup.Stop = 4, &turn
			accept(t, s, "late-turn", cleanup)
			current, err := s.Run(ctx, run.ID)
			if err != nil || current.State != "cancelled" || current.CapacityHeld || current.ThreadHeld || !current.Cleanup.ConfirmsRelease(true) {
				t.Fatal("instance release was lost or did not settle work", current, err)
			}
			if next := claim(t, s, registration); next.WorkID != queued.Work.ID {
				t.Fatal("wrong work claimed after workspace release", next)
			}
		})
	}
}

func TestStopUnsentReservationIsLocalAndCannotBeSentOrRequeued(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	if detail.Posts[0].Work.CanStop {
		t.Fatal("queued work showed running stop")
	}
	run := claim(t, s, registration)
	view, _ := s.Thread(ctx, detail.Thread.ID)
	if !view.Posts[0].Work.CanStop {
		t.Fatal("claimed reservation cannot be stopped", view)
	}
	stop := stopWork(t, s, run)
	if stop.State != "confirmed" || stop.Sent {
		t.Fatal(stop)
	}
	if ready, err := s.MarkRunDispatched(ctx, run.ID); err != nil || ready {
		t.Fatal("stopped reservation was sent", ready, err)
	}
	if err := s.RecoverLocalRuns(ctx); err != nil {
		t.Fatal(err)
	}
	view, _ = s.Thread(ctx, detail.Thread.ID)
	loaded, _ := s.Run(ctx, run.ID)
	session, _ := s.Session(ctx, run.Dispatch.Execution.SessionID)
	pending, _ := s.PendingStops(ctx)
	if view.Posts[0].Work.State != "cancelled" || view.Posts[0].Work.StopID != stop.ID || view.Posts[0].Work.CanStop || loaded.Sent || loaded.Result != nil || loaded.CapacityHeld || loaded.ThreadHeld || session.MayExist || session.LastPostSequence != 0 || len(pending) != 0 {
		t.Fatal(view, loaded, session, pending)
	}
	if next, err := s.ClaimNextRun(ctx, registration.MaxConcurrent, registration.Engines); err != nil || next != nil {
		t.Fatal("stopped work was requeued", next, err)
	}
}

func TestRecoverySettlesStopOnlyWhenDispatchWasUnadmitted(t *testing.T) {
	for _, test := range []struct {
		name   string
		report bool
	}{
		{name: "stop before admission"},
		{name: "unproven stop with an observed instance", report: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			ctx := testUserContext()
			s := testStore(t, ":memory:")
			project, registration := executionProject(t, s)
			detail := executionThread(t, s, project, "first")
			run := claim(t, s, registration)
			sent(t, s, run)
			stop := stopWork(t, s, run)
			if test.report {
				sendStop(t, s, stop)
				receipt := stopReceipt(stop, &p.StopEvidence{Mode: p.InterruptProcess, Root: p.ExitUnproven, Workload: p.ExitUnproven})
				receipt.Admission = p.Unknown
				receipt.Failure = &p.Failure{Code: "stop_unproven", Message: "exit not observed"}
				accept(t, s, "unproven", receipt)
			}
			if err := s.RecoverLocalRuns(ctx); err != nil {
				t.Fatal(err)
			}
			loaded, err := s.Run(ctx, run.ID)
			if err != nil {
				t.Fatal(err)
			}
			session, err := s.Session(ctx, run.Dispatch.Execution.SessionID)
			if err != nil {
				t.Fatal(err)
			}
			view, err := s.Thread(ctx, detail.Thread.ID)
			if err != nil {
				t.Fatal(err)
			}
			pending, err := s.PendingStops(ctx)
			if err != nil {
				t.Fatal(err)
			}
			work := view.Posts[0].Work
			if test.report {
				if len(pending) != 1 || work.State != "stopping" || !loaded.Sent || !loaded.CapacityHeld || !loaded.ThreadHeld || !session.MayExist {
					t.Fatal("unproven stop released an observed activity", pending, work, loaded, session)
				}
			} else if len(pending) != 0 || work.State != "cancelled" || work.StopID != stop.ID ||
				loaded.Sent || loaded.CapacityHeld || loaded.ThreadHeld || loaded.Result != nil || session.MayExist {
				t.Fatal("unadmitted work did not settle locally", pending, work, loaded, session)
			}
			if next, err := s.ClaimNextRun(ctx, registration.MaxConcurrent, registration.Engines); err != nil || next != nil {
				t.Fatal("stopped work was queued again", next, err)
			}
		})
	}
}

func TestStopDecisionPersistsAndOnlyProofReleasesWithoutInventingResult(t *testing.T) {
	ctx := testUserContext()
	filename := filepath.Join(t.TempDir(), "stop.db")
	s := testStore(t, filename)
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	_, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "next", Mention: registeredMention(t, s, "helper"), Body: "下一项"})
	if err != nil {
		t.Fatal(err)
	}
	run := claim(t, s, registration)
	sent(t, s, run)
	stop := stopWork(t, s, run)
	duplicate := stopWork(t, s, run)
	if !reflect.DeepEqual(stop, duplicate) || stop.Request.Execution != run.Dispatch.Execution || stop.Request.CommandID != stop.ID || stop.Request.InstanceID != "" {
		t.Fatal(stop, duplicate)
	}
	sendStop(t, s, stop)
	accepted := stopReceipt(stop, nil)
	accept(t, s, "cancel-accepted", accepted)
	loaded, _ := s.Run(ctx, run.ID)
	session, _ := s.Session(ctx, run.Dispatch.Execution.SessionID)
	if loaded.InputAccepted || session.LastPostSequence != 0 || !loaded.CapacityHeld || !loaded.ThreadHeld {
		t.Fatal("cancel acceptance became input acceptance or release", loaded, session)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = testStore(t, filename)
	pending, _ := s.PendingStops(ctx)
	if len(pending) != 1 || !pending[0].Sent || pending[0].State != "accepted" || !reflect.DeepEqual(pending[0].Request, stop.Request) {
		t.Fatal("restart lost stable stop command", pending)
	}
	if err := s.MarkExecutionsUncertain(ctx); err != nil {
		t.Fatal(err)
	}
	unknown := observationFor(run, "unknown", 0)
	if err := s.ApplyObservations(ctx, []p.Observation{unknown}); err != nil {
		t.Fatal(err)
	}
	view, _ := s.Thread(ctx, detail.Thread.ID)
	if view.Posts[0].Work.State != "stopping" || view.Posts[0].Work.CanStop {
		t.Fatal("snapshot hid stop intent", view)
	}
	if next, err := s.ClaimNextRun(ctx, registration.MaxConcurrent, registration.Engines); err != nil || next != nil {
		t.Fatal("unproven stop released work", next, err)
	}
	proof := stopReceipt(stop, provenStop())
	accept(t, s, "cancel-proof", proof)
	accept(t, s, "proof-copy", proof)
	accept(t, s, "late-accepted", accepted)
	loaded, _ = s.Run(ctx, run.ID)
	view, _ = s.Thread(ctx, detail.Thread.ID)
	if loaded.Result != nil || loaded.CapacityHeld || loaded.ThreadHeld || loaded.InputAccepted || loaded.Cleanup == nil || !loaded.Cleanup.ConfirmsStop() || view.Posts[0].Work.State != "cancelled" {
		t.Fatal("proof was lost or a terminal was invented", loaded, view)
	}
	newRun := claim(t, s, registration)
	running := observationFor(run, "running", 5)
	if err := s.ApplyObservations(ctx, []p.Observation{running}); err != nil {
		t.Fatal(err)
	}
	old, _ := s.Run(ctx, run.ID)
	newState, _ := s.Run(ctx, newRun.ID)
	if old.CapacityHeld || old.ThreadHeld || !newState.ThreadHeld {
		t.Fatal("old snapshot reclaimed released resources", old, newState)
	}
}

func TestStopAndCompletedResultRetainRealPublicationInEitherOrder(t *testing.T) {
	for _, resultFirst := range []bool{false, true} {
		t.Run(map[bool]string{false: "stop-first", true: "result-first"}[resultFirst], func(t *testing.T) {
			ctx := testUserContext()
			s := testStore(t, ":memory:")
			project, registration := executionProject(t, s)
			detail := executionThread(t, s, project, "first")
			_, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "next", Mention: registeredMention(t, s, "helper"), Body: "下一项"})
			if err != nil {
				t.Fatal(err)
			}
			run := claim(t, s, registration)
			sent(t, s, run)
			accept(t, s, "started", event(run, 1, p.ActivityStarted))
			stop := stopWork(t, s, run)
			sendStop(t, s, stop)
			result := final(run, "真正完成的最终回复")
			if resultFirst {
				accept(t, s, "result", result)
				if next, err := s.ClaimNextRun(ctx, registration.MaxConcurrent, registration.Engines); err != nil || next != nil {
					t.Fatal("Completed without cleanup released Thread", next, err)
				}
			}
			accept(t, s, "proof", stopReceipt(stop, provenStop()))
			next := claim(t, s, registration)
			if !resultFirst {
				if _, err := s.db.Exec(`
create temp table stop_writes (stop_id text not null);
create temp trigger record_stop_write after update on work_stop
begin insert into stop_writes values (new.id); end;`); err != nil {
					t.Fatal(err)
				}
				accept(t, s, "result", result)
				var writes int
				if err := s.db.QueryRow("select count(*) from stop_writes where stop_id=?", stop.ID).Scan(&writes); err != nil || writes != 1 {
					t.Fatal("late result must settle the stop once", writes, err)
				}
			}
			accept(t, s, "result-copy", result)
			oldStop := event(run, 4, p.StopReported)
			oldStop.Stop = &p.StopEvidence{Mode: p.InterruptProcess, Root: p.ExitUnproven, Workload: p.ExitUnproven}
			accept(t, s, "old-unproven-stop", oldStop)
			loaded, _ := s.Run(ctx, run.ID)
			view, _ := s.Thread(ctx, detail.Thread.ID)
			newRun, _ := s.Run(ctx, next.ID)
			if loaded.FinalPostID == "" || loaded.CapacityHeld || loaded.ThreadHeld || !loaded.Cleanup.ConfirmsStop() || view.Posts[0].Work.State != "completed" || len(view.Posts) != 3 || view.Posts[2].Body != result.Output || !newRun.ThreadHeld {
				t.Fatal("stop lost real result or affected later work", loaded, view, newRun)
			}
		})
	}
}

func TestStopSuppressesCorrectionBeforeOrAfterNextRunIsClaimed(t *testing.T) {
	for _, stage := range []string{"waiting", "unsent", "sent"} {
		t.Run(stage, func(t *testing.T) {
			ctx := testUserContext()
			s := testStore(t, ":memory:")
			project, registration := executionProject(t, s)
			detail := executionThread(t, s, project, "first")
			source := claim(t, s, registration)
			sent(t, s, source)
			bad := final(source, "@unknown")
			bad.Stop = provenStop()
			accept(t, s, "invalid", bad)
			target := source
			if stage != "waiting" {
				target = claim(t, s, registration)
			}
			if stage == "sent" {
				sent(t, s, target)
				accept(t, s, "fix-started", event(target, 1, p.ActivityStarted))
			}
			stop := stopWork(t, s, target)
			if stop.RunID != target.ID {
				t.Fatal("stop targeted old source", stop, target)
			}
			if stage == "sent" {
				sendStop(t, s, stop)
				accept(t, s, "proof", stopReceipt(stop, provenStop()))
				bad = final(target, "@unknown")
				accept(t, s, "late-invalid-final", bad)
			}
			late := p.Receipt{Execution: source.Dispatch.Execution, CommandID: source.Dispatch.CommandID, InstanceID: "instance-" + source.ID, Admission: p.Admitted}
			accept(t, s, "source-late", late)
			if err := s.RecoverLocalRuns(ctx); err != nil {
				t.Fatal(err)
			}
			if next, err := s.ClaimNextRun(ctx, registration.MaxConcurrent, registration.Engines); err != nil || next != nil {
				t.Fatal("stop created another correction", next, err)
			}
			view, _ := s.Thread(ctx, detail.Thread.ID)
			if view.Posts[0].Work.State != "cancelled" || view.Posts[0].Work.PendingFeedbackFor != "" || view.Posts[0].Work.CanStop || len(view.Posts) != 1 {
				t.Fatal(view)
			}
		})
	}
}

func TestFailedWorkCanStopOnlyWhileResourcesAreHeld(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	accept(t, s, "failed", terminal(run, 2, p.Failed))
	view, _ := s.Thread(ctx, detail.Thread.ID)
	if view.Posts[0].Work.State != "failed" || !view.Posts[0].Work.CanStop {
		t.Fatal(view)
	}
	stop := stopWork(t, s, run)
	sendStop(t, s, stop)
	accept(t, s, "proof", stopReceipt(stop, provenStop()))
	view, _ = s.Thread(ctx, detail.Thread.ID)
	if view.Posts[0].Work.State != "failed" || view.Posts[0].Work.CanStop || view.Posts[0].Work.Failure == nil {
		t.Fatal("release lost actual failure", view)
	}
}

func TestExplicitUncreatedSessionProofAllowsOriginalThreadAgentFirstUse(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	stop := stopWork(t, s, run)
	sendStop(t, s, stop)
	result := terminal(run, 1, p.Cancelled)
	result.InstanceID = "receipt-only-identity"
	result.SessionNotCreated = true
	result.Stop = &p.StopEvidence{Mode: p.InterruptNone, ActivityStopped: true, Root: p.ExitNotApplicable, Workload: p.ExitNotApplicable}
	accept(t, s, "uncreated", result)
	receipt := stopReceipt(stop, result.Stop)
	receipt.InstanceID = result.InstanceID
	accept(t, s, "stop-proof", receipt)
	session, _ := s.Session(ctx, run.Dispatch.Execution.SessionID)
	loaded, _ := s.Run(ctx, run.ID)
	if session.MayExist || session.Handle != nil || session.LastPostSequence != 0 || loaded.NativeObserved || loaded.InputAccepted {
		t.Fatal("synthetic admission identity became a native session", session, loaded)
	}
	_, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "continue", Mention: threadAgentMention(detail.ThreadAgents[0].ID), Body: "首次开始"})
	if err != nil {
		t.Fatal(err)
	}
	next := claim(t, s, registration)
	if next.Dispatch.Resume != nil || next.Dispatch.Execution.SessionID != run.Dispatch.Execution.SessionID || next.BackgroundFrom != 1 {
		t.Fatal(next)
	}
	contradictory := observationFor(run, "unknown", result.Seq)
	contradictory.InstanceID = result.InstanceID
	contradictory.Handle = &p.SessionHandle{EngineID: "fake", SessionID: run.Dispatch.Execution.SessionID, NativeID: "old-impossible-native"}
	requireCode(t, s.ApplyObservations(ctx, []p.Observation{contradictory}), "conflict")
	sent(t, s, next)
	opened := event(next, 1, p.SessionOpened)
	opened.Handle = &p.SessionHandle{EngineID: "fake", SessionID: next.Dispatch.Execution.SessionID, NativeID: "first-actual-native"}
	accept(t, s, "first-native", opened)
	session, _ = s.Session(ctx, run.Dispatch.Execution.SessionID)
	if session.Handle == nil || session.Handle.NativeID != opened.Handle.NativeID {
		t.Fatal("old absence prevented a later Run's first native session", session)
	}
	late := p.Receipt{Execution: run.Dispatch.Execution, CommandID: run.Dispatch.CommandID, InstanceID: result.InstanceID, Admission: p.Accepted}
	requireCode(t, s.AcceptExecutionFact(ctx, "contradictory-accepted", late), "conflict")
}

func TestUncreatedSessionProofRejectsActualNativeEvidence(t *testing.T) {
	for _, evidence := range []string{"opened-without-handle", "accepted", "active-tool"} {
		t.Run(evidence, func(t *testing.T) {
			ctx := testUserContext()
			s := testStore(t, ":memory:")
			project, registration := executionProject(t, s)
			executionThread(t, s, project, "first")
			run := claim(t, s, registration)
			sent(t, s, run)
			switch evidence {
			case "opened-without-handle":
				accept(t, s, "opened", event(run, 1, p.SessionOpened))
			case "accepted":
				accept(t, s, "accepted", p.Receipt{Execution: run.Dispatch.Execution, CommandID: run.Dispatch.CommandID, InstanceID: "instance-" + run.ID, Admission: p.Accepted})
			case "active-tool":
				receivePost(t, s, "tool", activePost(run, "post", "已经在执行"))
			}
			result := terminal(run, 2, p.Cancelled)
			result.SessionNotCreated = true
			result.Stop = &p.StopEvidence{Mode: p.InterruptNone, ActivityStopped: true, Root: p.ExitNotApplicable, Workload: p.ExitNotApplicable}
			requireCode(t, s.AcceptExecutionFact(ctx, "uncreated", result), "conflict")
			loaded, _ := s.Run(ctx, run.ID)
			session, _ := s.Session(ctx, run.Dispatch.Execution.SessionID)
			if loaded.Result != nil || !loaded.CapacityHeld || !session.MayExist {
				t.Fatal("contradictory proof released activity", loaded, session)
			}
		})
	}
}

func TestStopIntentAndProofAreTransactional(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	if _, err := s.db.Exec("create trigger reject_stop before insert on work_stop begin select raise(abort,'injected'); end"); err != nil {
		t.Fatal(err)
	}
	if result, err := s.StopWork(ctx, run.ThreadID, run.WorkID); err == nil || result.StopID != "" {
		t.Fatal("failed intent returned success", result, err)
	}
	if _, err := s.db.Exec("drop trigger reject_stop"); err != nil {
		t.Fatal(err)
	}
	view, _ := s.Thread(ctx, detail.Thread.ID)
	if view.Posts[0].Work.StopID != "" || view.Posts[0].Work.State != "dispatching" || !view.Posts[0].Work.CanStop {
		t.Fatal(view)
	}
	stop := stopWork(t, s, run)
	sendStop(t, s, stop)
	if _, err := s.db.Exec("create trigger reject_projection before update on work begin select raise(abort,'injected'); end"); err != nil {
		t.Fatal(err)
	}
	proof := stopReceipt(stop, provenStop())
	if err := s.AcceptExecutionFact(ctx, "proof", proof); err == nil {
		t.Fatal("failed proof transaction accepted")
	}
	loaded, _ := s.Run(ctx, run.ID)
	pending, _ := s.PendingStops(ctx)
	var facts int
	if err := s.db.QueryRow("select count(*) from execution_message where message_id='proof'").Scan(&facts); err != nil {
		t.Fatal(err)
	}
	if !loaded.CapacityHeld || !loaded.ThreadHeld || loaded.Cleanup != nil || len(pending) != 1 || pending[0].Receipt != nil || facts != 0 {
		t.Fatal("partial proof transaction", loaded, pending, facts)
	}
	if _, err := s.db.Exec("drop trigger reject_projection"); err != nil {
		t.Fatal(err)
	}
	accept(t, s, "proof", proof)
}

func TestStopAndSendReservationHaveOneTransactionOrder(t *testing.T) {
	for range 12 {
		ctx := testUserContext()
		s := testStore(t, ":memory:")
		project, registration := executionProject(t, s)
		executionThread(t, s, project, "first")
		run := claim(t, s, registration)
		start := make(chan struct{})
		var done sync.WaitGroup
		var marked bool
		var stopped Work
		var markErr, stopErr error
		done.Add(2)
		go func() { defer done.Done(); <-start; marked, markErr = s.MarkRunDispatched(ctx, run.ID) }()
		go func() { defer done.Done(); <-start; stopped, stopErr = s.StopWork(ctx, run.ThreadID, run.WorkID) }()
		close(start)
		done.Wait()
		if markErr != nil || stopErr != nil {
			t.Fatal(markErr, stopErr)
		}
		loaded, _ := s.Run(ctx, run.ID)
		if marked {
			if !loaded.Sent || !loaded.CapacityHeld || stopped.State != "stopping" {
				t.Fatal("sent reservation was treated as local cancellation", loaded, stopped)
			}
		} else if loaded.Sent || loaded.CapacityHeld || loaded.ThreadHeld || stopped.State != "cancelled" {
			t.Fatal("local stop still allowed dispatch", loaded, stopped)
		}
	}
}

func TestStopAndCorrectionClaimNeverLeaveAnotherInputEligible(t *testing.T) {
	for range 8 {
		ctx := testUserContext()
		s := testStore(t, ":memory:")
		project, registration := executionProject(t, s)
		executionThread(t, s, project, "first")
		source := claim(t, s, registration)
		sent(t, s, source)
		bad := final(source, "@unknown")
		bad.Stop = provenStop()
		accept(t, s, "bad", bad)
		start := make(chan struct{})
		var done sync.WaitGroup
		var fix *Run
		var stopped Work
		var claimErr, stopErr error
		done.Add(2)
		go func() {
			defer done.Done()
			<-start
			fix, claimErr = s.ClaimNextRun(ctx, registration.MaxConcurrent, registration.Engines)
		}()
		go func() { defer done.Done(); <-start; stopped, stopErr = s.StopWork(ctx, source.ThreadID, source.WorkID) }()
		close(start)
		done.Wait()
		if claimErr != nil || stopErr != nil || stopped.State != "cancelled" || stopped.PendingFeedbackFor != "" {
			t.Fatal(fix, stopped, claimErr, stopErr)
		}
		if fix != nil {
			if ready, err := s.MarkRunDispatched(ctx, fix.ID); err != nil || ready {
				t.Fatal("concurrent correction escaped stop intent", ready, err)
			}
		}
		if next, err := s.ClaimNextRun(ctx, registration.MaxConcurrent, registration.Engines); err != nil || next != nil {
			t.Fatal("stopped correction was claimable again", next, err)
		}
	}
}
