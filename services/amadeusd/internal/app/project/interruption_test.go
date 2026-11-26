package project

import (
	"path/filepath"
	"reflect"
	"sync"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func TestQueuedCancellationWorksWithoutReadyWorkspaceOrExecutor(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail, err := s.CreateThread(ctx, CreateThreadInput{ClientID: "offline", ProjectID: project.ID, Title: "等待环境", Mention: registeredMention(t, s, "helper"), Body: "尚未准备工作区"})
	if err != nil {
		t.Fatal(err)
	}
	before, _ := s.Session(ctx, detail.ThreadAgents[0].SessionID)
	cancelled, err := s.CancelQueuedWork(ctx, detail.Thread.ID, detail.Posts[0].Work.ID)
	if err != nil || cancelled.State != "cancelled" {
		t.Fatal(cancelled, err)
	}
	duplicate, err := s.CancelQueuedWork(ctx, detail.Thread.ID, cancelled.ID)
	if err != nil || !reflect.DeepEqual(cancelled, duplicate) {
		t.Fatal(duplicate, err)
	}
	loaded, _ := s.Thread(ctx, detail.Thread.ID)
	after, _ := s.Session(ctx, detail.ThreadAgents[0].SessionID)
	if len(loaded.Posts) != 1 || loaded.Posts[0].Body != detail.Posts[0].Body || loaded.Posts[0].Work.State != "cancelled" || !reflect.DeepEqual(detail.ThreadAgents, loaded.ThreadAgents) || !reflect.DeepEqual(detail.Workspace, loaded.Workspace) || !reflect.DeepEqual(before, after) {
		t.Fatal("cancellation changed collaboration or session", loaded, before, after)
	}
	if run, err := s.ClaimNextRun(ctx, registration.MaxConcurrent, registration.Engines); err != nil || run != nil {
		t.Fatal(run, err)
	}
}

func TestCancelledQueueSurvivesRestartAndThreadAgentCanStartLater(t *testing.T) {
	ctx := testUserContext()
	filename := filepath.Join(t.TempDir(), "queued-cancel.db")
	s := testStore(t, filename)
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	b, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "b", Mention: registeredMention(t, s, "helper"), Body: "取消这项工作"})
	if err != nil {
		t.Fatal(err)
	}
	c, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "c", Mention: registeredMention(t, s, "helper"), Body: "保留这项工作"})
	if err != nil {
		t.Fatal(err)
	}
	first := claim(t, s, registration)
	sent(t, s, first)
	if _, err := s.CancelQueuedWork(ctx, detail.Thread.ID, b.Work.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = testStore(t, filename)
	if result, err := s.CancelQueuedWork(ctx, detail.Thread.ID, b.Work.ID); err != nil || result.State != "cancelled" {
		t.Fatal(result, err)
	}
	if next, err := s.ClaimNextRun(ctx, registration.MaxConcurrent, registration.Engines); err != nil || next != nil {
		t.Fatal("cancel released another work's Thread", next, err)
	}
	completed := final(first, "第一项完成")
	completed.Stop = provenStop()
	accept(t, s, "first-completed", completed)
	next := claim(t, s, registration)
	if next.WorkID != c.Work.ID {
		t.Fatal("cancelled work was dispatched or queue order changed", next)
	}
	sent(t, s, next)
	completed = final(next, "后续项完成")
	completed.Stop = provenStop()
	accept(t, s, "next-completed", completed)
	thread, _ := s.Thread(ctx, detail.Thread.ID)
	var threadAgent ThreadAgent
	for _, candidate := range thread.ThreadAgents {
		if candidate.ID == b.Work.ThreadAgentID {
			threadAgent = candidate
		}
	}
	if threadAgent.ID == "" {
		t.Fatal("cancel removed Thread Agent", thread)
	}
	continued, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "continue-b", Mention: threadAgentMention(threadAgent.ID), Body: "现在开始"})
	if err != nil {
		t.Fatal(err)
	}
	later := claim(t, s, registration)
	session, _ := s.Session(ctx, threadAgent.SessionID)
	if later.WorkID != continued.Work.ID || later.Dispatch.Execution.SessionID != threadAgent.SessionID || later.Dispatch.Execution.AgentID != threadAgent.ID || later.Dispatch.Resume != nil || later.BackgroundFrom != 1 || session.MayExist || session.LastPostSequence != 0 {
		t.Fatal("cancelled Thread Agent did not retain its unused session", later, session)
	}
	var cancelledRuns int
	if err := s.db.QueryRow("select count(*) from execution_run where work_id=?", b.Work.ID).Scan(&cancelledRuns); err != nil || cancelledRuns != 0 {
		t.Fatal("cancelled input executed", cancelledRuns, err)
	}
}

func TestQueuedCancellationAndClaimHaveOneTransactionWinner(t *testing.T) {
	for range 12 {
		ctx := testUserContext()
		s := testStore(t, ":memory:")
		project, registration := executionProject(t, s)
		detail := executionThread(t, s, project, "race")
		var run *Run
		var cancelled Work
		var claimErr, cancelErr error
		start := make(chan struct{})
		var done sync.WaitGroup
		done.Add(2)
		go func() {
			defer done.Done()
			<-start
			run, claimErr = s.ClaimNextRun(ctx, registration.MaxConcurrent, registration.Engines)
		}()
		go func() {
			defer done.Done()
			<-start
			cancelled, cancelErr = s.CancelQueuedWork(ctx, detail.Thread.ID, detail.Posts[0].Work.ID)
		}()
		close(start)
		done.Wait()
		if claimErr != nil {
			t.Fatal(claimErr)
		}
		loaded, _ := s.Thread(ctx, detail.Thread.ID)
		if run != nil {
			requireCode(t, cancelErr, "conflict")
			if loaded.Posts[0].Work.State != "dispatching" {
				t.Fatal(run, cancelled, loaded)
			}
		} else if cancelErr != nil || cancelled.State != "cancelled" || loaded.Posts[0].Work.State != "cancelled" {
			t.Fatal("neither cancellation nor claim won", run, cancelled, cancelErr, loaded)
		}
	}
}

func TestQueuedCancellationRejectsWrongScopeAndRollsBackStorageFailure(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	other := executionThread(t, s, project, "other")
	_, err := s.CancelQueuedWork(ctx, other.Thread.ID, detail.Posts[0].Work.ID)
	requireCode(t, err, "not_found")
	if _, err := s.db.Exec("create trigger reject_cancel before update on work begin select raise(abort,'injected'); end"); err != nil {
		t.Fatal(err)
	}
	if result, err := s.CancelQueuedWork(ctx, detail.Thread.ID, detail.Posts[0].Work.ID); err == nil || result.ID != "" {
		t.Fatal("failed save reported cancellation", result, err)
	}
	if _, err := s.db.Exec("drop trigger reject_cancel"); err != nil {
		t.Fatal(err)
	}
	run := claim(t, s, registration)
	if run.WorkID != detail.Posts[0].Work.ID {
		t.Fatal("failed cancellation consumed work", run)
	}
	_, err = s.CancelQueuedWork(ctx, detail.Thread.ID, run.WorkID)
	requireCode(t, err, "conflict")
	sent(t, s, run)
	accept(t, s, "started", event(run, 1, p.ActivityStarted))
	_, err = s.CancelQueuedWork(ctx, detail.Thread.ID, run.WorkID)
	requireCode(t, err, "conflict")
}
