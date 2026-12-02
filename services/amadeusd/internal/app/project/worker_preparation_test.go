package project

import (
	"database/sql"
	"slices"
	"strings"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func TestInitialWorkerInputUsesOnlyChristinasSelectionAndResumesWithUnseenPosts(t *testing.T) {
	s := testStore(t, ":memory:")
	ctx := t.Context()
	project, maxConcurrent := executionProject(t, s)
	maxConcurrent = 2
	router, err := s.SetRouterAgent(ctx, RouterExecutionConfig{DriverID: "fake"})
	if err != nil {
		t.Fatal(err)
	}
	discussion, err := s.CreateThread(ctx, CreateThreadInput{ClientID: "discussion", ProjectID: project.ID, Title: "Review", Body: "未选中的较早发言"})
	if err != nil {
		t.Fatal(err)
	}
	threadID := discussion.Thread.ID
	post := func(clientID, body string, mention *MentionInput) Post {
		t.Helper()
		value, err := s.CreatePost(ctx, threadID, CreatePostInput{ClientID: clientID, Body: body, Mention: mention})
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	edit := func(postID, body string) {
		t.Helper()
		if err := s.change(ctx, func(tx *sql.Tx) error {
			_, err := editPost(ctx, tx, discussion.Thread, postID, body, Author{Kind: "agent", ID: router.ID, Name: router.Name})
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}
	handoff := post("handoff", "交接初版", nil)
	edit(handoff.ID, "交接指定版本")
	trigger := post("review", "请评审代码", registeredMention(t, s, "helper"))

	detail, err := s.Thread(ctx, threadID)
	if err != nil {
		t.Fatal(err)
	}
	request := pendingTestWorkspace(t, s, detail)
	if _, err := s.MarkWorkspaceDispatched(ctx, request); err != nil {
		t.Fatal(err)
	}
	result := workspaceResult(request, "ready")
	result.Cwd = "/repo/.amadeus/" + threadID
	if err := s.AcceptWorkspaceResult(ctx, "workspace-ready", result); err != nil {
		t.Fatal(err)
	}

	preparation := claim(t, s, maxConcurrent)
	if preparation.WorkID == trigger.Work.ID || preparation.Dispatch.Config.Role != "router" ||
		!strings.Contains(preparation.Dispatch.Input, "请评审代码") || strings.Contains(preparation.Dispatch.Input, "交接指定版本") {
		t.Fatal(preparation.Dispatch.Input)
	}
	sent(t, s, preparation)
	read := toolValue[threadDiscussion](t, s, routerToolRequest(preparation, &p.ReadThread{}, "", threadID))
	if len(read.Posts) != 3 || read.Posts[1].Revision != 2 {
		t.Fatal(read.Posts)
	}
	choice := routerToolRequest(preparation, &p.PrepareWorkerContext{WorkerContextSelection: p.WorkerContextSelection{
		Posts: []p.WorkerContextPost{{PostID: handoff.ID, Revision: 2}}, Note: "关注重试",
	}}, "choose", "")
	for range 2 {
		if !toolValue[struct {
			Accepted bool `json:"accepted"`
		}](t, s, choice).Accepted {
			t.Fatal("expected accepted context choice")
		}
	}
	tooLate := choice
	tooLate.Input.OperationID = "change"
	_, err = s.HandleThreadTool(ctx, tooLate)
	requireToolCode(t, err, "conflict")
	if run, err := s.ClaimNextRun(ctx, maxConcurrent); err != nil || run != nil {
		t.Fatal("worker claimed before context preparation released the Thread", run, err)
	}
	post("waiting", "排队时的普通发言", nil)
	edit(handoff.ID, "交接更新版本")
	edit(trigger.ID, "已编辑触发帖")
	completion := terminal(preparation, 1, p.Completed)
	completion.Stop = provenStop()
	accept(t, s, "prepared", &completion)

	worker := claim(t, s, maxConcurrent)
	if worker.WorkID != trigger.Work.ID || !strings.Contains(worker.Dispatch.Input, "<router_note>\n关注重试\n</router_note>") ||
		strings.Count(worker.Dispatch.Input, "请评审代码") != 1 || !strings.Contains(worker.Dispatch.Input, "交接指定版本") {
		t.Fatal(worker.Dispatch.Input)
	}
	for _, excluded := range []string{"未选中的较早发言", "交接初版", "交接更新版本", "已编辑触发帖", "排队时的普通发言", completion.Output} {
		if strings.Contains(worker.Dispatch.Input, excluded) {
			t.Fatal("unexpected initial input", excluded)
		}
	}
	sent(t, s, worker)
	refusal := refusedBeforeConstruction(worker, "session_not_opened", "retry", true)
	accept(t, s, "refusal", &refusal)
	retry := claim(t, s, maxConcurrent)
	if retry.WorkID != worker.WorkID || retry.ID == worker.ID || retry.Dispatch.Input != worker.Dispatch.Input {
		t.Fatal("retry changed frozen context")
	}
	sent(t, s, retry)
	done := terminal(retry, 1, p.Completed)
	done.Handle = &p.SessionHandle{DriverID: "fake", SessionID: retry.Dispatch.Execution.SessionID, NativeID: "original-history"}
	done.Stop = provenStop()
	accept(t, s, "worker-done", &done)
	session, err := s.Session(ctx, done.Handle.SessionID)
	if err != nil || session.LastPostSequence != 0 || !slices.Equal(session.ReceivedPostSequences, []int64{2, 3}) {
		t.Fatal(session, err)
	}
	followup := post("followup", "请继续", threadAgentMention(trigger.Work.ThreadAgentID))
	next := claim(t, s, maxConcurrent)
	if next.WorkID != followup.Work.ID || next.Dispatch.Resume == nil || next.Dispatch.Resume.NativeID != "original-history" ||
		!strings.Contains(next.Dispatch.Input, "未选中的较早发言") || !strings.Contains(next.Dispatch.Input, "排队时的普通发言") ||
		strings.Contains(next.Dispatch.Input, "交接更新版本") {
		t.Fatal(next.Dispatch.Input)
	}
}

func TestWorkerCanStartWhenQueuedPreparationDriverBecomesUnavailable(t *testing.T) {
	s := testStore(t, ":memory:")
	ctx := t.Context()
	project, maxConcurrent := executionProject(t, s)
	if _, err := s.SetRouterAgent(ctx, RouterExecutionConfig{DriverID: "dsh"}); err != nil {
		t.Fatal(err)
	}
	detail := executionThread(t, s, project, "unavailable-preparation")
	trigger := detail.Posts[0]

	s.catalog = catalogWithUnavailableDriver{executionCatalog: s.catalog, id: "dsh"}
	worker := claim(t, s, maxConcurrent)
	if worker.WorkID != trigger.Work.ID || worker.Dispatch.Config.DriverID != "fake" {
		t.Fatalf("expected the original Worker to run without preparation, got %+v", worker)
	}
}

func TestWorkerPreparationFallbackAndCancellation(t *testing.T) {
	for _, name := range []string{"empty", "failed", "timeout", "cancelled"} {
		t.Run(name, func(t *testing.T) {
			s := testStore(t, ":memory:")
			ctx := t.Context()
			project, maxConcurrent := executionProject(t, s)
			if _, err := s.SetRouterAgent(ctx, RouterExecutionConfig{DriverID: "fake"}); err != nil {
				t.Fatal(err)
			}
			detail := executionThread(t, s, project, name)
			trigger := detail.Posts[0]
			preparation := claim(t, s, maxConcurrent)
			sent(t, s, preparation)
			request := routerToolRequest(preparation, &p.PrepareWorkerContext{}, "choose", "")
			switch name {
			case "empty":
				toolValue[map[string]bool](t, s, request)
			case "cancelled":
				if work, err := s.CancelQueuedWork(ctx, detail.Thread.ID, trigger.Work.ID); err != nil || work.State != "cancelled" {
					t.Fatal(work, err)
				}
			case "timeout":
				if _, err := s.db.Exec("update worker_initial_context set deadline=0 where work_id=?", trigger.Work.ID); err != nil {
					t.Fatal(err)
				}
				if run, err := s.ClaimNextRun(ctx, maxConcurrent); err != nil || run != nil {
					t.Fatal("expired preparation still owns the Thread", run, err)
				}
			}
			if name == "cancelled" || name == "timeout" {
				stops, err := s.PendingStops(ctx)
				if err != nil || len(stops) != 1 || stops[0].RunID != preparation.ID {
					t.Fatal(stops, err)
				}
				_, err = s.HandleThreadTool(ctx, request)
				requireToolCode(t, err, "forbidden")
			}
			terminalState := p.Completed
			if name == "failed" {
				terminalState = p.Failed
			}
			completion := terminal(preparation, 1, terminalState)
			completion.Stop = provenStop()
			accept(t, s, "prepared", &completion)
			if name == "cancelled" {
				if worker, err := s.ClaimNextRun(ctx, maxConcurrent); err != nil || worker != nil {
					t.Fatal("cancelled worker was dispatched", worker, err)
				}
				return
			}
			worker := claim(t, s, maxConcurrent)
			if worker.WorkID != trigger.Work.ID || strings.Count(worker.Dispatch.Input, trigger.Body) != 1 ||
				strings.Contains(worker.Dispatch.Input, "<context_posts>") || strings.Contains(worker.Dispatch.Input, "<router_note>") {
				t.Fatal(worker.Dispatch.Input)
			}
			current, err := s.Thread(ctx, detail.Thread.ID)
			if err != nil || len(current.Posts) != 1 || len(current.ThreadAgents) != 1 {
				t.Fatal(current, err)
			}
		})
	}
}
