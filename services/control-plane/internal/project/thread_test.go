package project

import (
	"encoding/json"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	p "github.com/Cosss7/tina/packages/protocol"
)

func threadNode(t *testing.T, s *Service, projectID string) p.Register {
	t.Helper()
	agent, err := s.ConfigureAgent(testCtx, projectID, "worker-"+projectID, "Worker", "fake", "node", ".", "human")
	if err != nil {
		t.Fatal(err)
	}
	if err := s.EnrollNode(testCtx, "node", "node", strings.Repeat("a", 32)); err != nil {
		t.Fatal(err)
	}
	registration := p.Register{NodeID: "node", Name: "node", Version: "test", MaxConcurrent: 2, Engines: []p.EngineRegistration{{ID: "fake", Capabilities: p.Capabilities{Interrupt: p.InterruptTurn}}}, Agents: []p.AgentRegistration{{ID: agent.ID, ProjectID: projectID, Role: "worker", EngineID: "fake"}}}
	if err := s.RegisterNode(testCtx, registration); err != nil {
		t.Fatal(err)
	}
	return registration
}

func postThread(t *testing.T, s *Service, task Task, clientID, text, agentID string) ThreadMessage {
	t.Helper()
	message, err := s.PostMessage(testCtx, task.ProjectID, task.ID, clientID, text, agentID, "human")
	if err != nil {
		t.Fatal(err)
	}
	return message
}

func claimThread(t *testing.T, s *Service, registration p.Register) p.Dispatch {
	t.Helper()
	dispatch, err := s.Claim(testCtx, registration)
	if err != nil || dispatch == nil {
		t.Fatalf("claim: %+v %v", dispatch, err)
	}
	return *dispatch
}

func finishThread(t *testing.T, s *Service, dispatch p.Dispatch, output string, state p.TerminalState) p.Result {
	t.Helper()
	result := p.Result{Execution: dispatch.Execution, CommandID: dispatch.CommandID, InstanceID: "instance-" + dispatch.Execution.RunID, Seq: 1, OccurredAt: time.Now().UTC(), State: state, Output: output,
		Stop: &p.StopEvidence{Mode: p.InterruptTurn, ActivityStopped: true, Root: p.ExitNotApplicable, Workload: p.ExitNotApplicable}, Usage: &p.Usage{InputTokens: 3, OutputTokens: 4}}
	if state == p.Failed {
		result.Failure = &p.Failure{Code: "engine_failed", Message: "模型进程失败"}
	}
	if err := s.Receive(testCtx, dispatch.Execution.NodeID, p.Frame{ID: "result-" + dispatch.Execution.RunID, Message: &result}); err != nil {
		t.Fatal(err)
	}
	return result
}

func readThread(t *testing.T, s *Service, task Task) ThreadView {
	t.Helper()
	view, err := s.Thread(testCtx, task.ProjectID, task.ID)
	if err != nil {
		t.Fatal(err)
	}
	return view
}

func TestThreadMessagesAreDurableIdempotentAndProjectScoped(t *testing.T) {
	path := filepath.Join(t.TempDir(), "control.db")
	s := openTest(t, path)
	task := setup(t, s, "p")
	other := setup(t, s, "other")
	saved := postThread(t, s, task, "save", "确定采用兼容接口", "")
	message := postThread(t, s, task, "ask", "请解释这项决定", "worker-p")
	if saved.State != "saved" || message.State != "waiting" || len(message.Attempts) != 0 {
		t.Fatal(saved, message)
	}
	if _, err := s.PostMessage(testCtx, "other", task.ID, "cross", "bad", "", "human"); code(err) != "not_found" {
		t.Fatal("cross-project task accepted", err)
	}
	if _, err := s.PostMessage(testCtx, "p", task.ID, "cross-agent", "bad", "worker-other", "human"); code(err) != "not_found" {
		t.Fatal("cross-project Agent accepted", err)
	}
	if _, err := s.Thread(testCtx, "other", task.ID); code(err) != "not_found" {
		t.Fatal("cross-project thread leaked", err)
	}
	if _, err := s.RetryMessage(testCtx, "other", other.ID, message.ID, "retry", "human"); code(err) != "not_found" {
		t.Fatal("cross-task retry accepted", err)
	}
	if _, err := s.PostMessage(testCtx, "p", task.ID, "ask", "different", "worker-p", "human"); code(err) != "conflict" {
		t.Fatal("client identity allowed changed content", err)
	}
	s.Close()
	s = openTest(t, path)
	replayed := postThread(t, s, task, "ask", "请解释这项决定", "worker-p")
	view := readThread(t, s, task)
	if replayed.ID != message.ID || len(view.Messages) != 2 || len(view.Entries) != 2 || replayed.State != "waiting" {
		t.Fatal("restart or retry lost/duplicated messages", replayed, view)
	}
}

func TestDiscussionQueueFreezesContextAndFactsAreIdempotent(t *testing.T) {
	s := openTest(t, ":memory:")
	task := setup(t, s, "p")
	registration := threadNode(t, s, "p")
	background := postThread(t, s, task, "background", "原始要求 TOKEN-A", "")
	a := postThread(t, s, task, "A", "请解释 TOKEN-A", "worker-p")
	first := claimThread(t, s, registration)
	firstRun, err := s.GetRun(testCtx, "p", first.Execution.RunID)
	if err != nil || !slices.Contains(firstRun.ContextEntryIDs, background.ID) || !slices.Contains(firstRun.ContextEntryIDs, a.ID) {
		t.Fatal("dispatch did not freeze thread sources", firstRun, err)
	}
	b := postThread(t, s, task, "B", "补充 TOKEN-B", "worker-p")
	if b.State != "waiting" || len(b.Attempts) != 0 {
		t.Fatal("busy message pretended to be handled", b)
	}
	if dispatch, err := s.Claim(testCtx, registration); err != nil || dispatch != nil {
		t.Fatal("same task executed concurrent discussion", dispatch, err)
	}
	result := finishThread(t, s, first, `{"reply":"保留 TOKEN-A 的决定"}`, p.Completed)
	if err := s.Receive(testCtx, "node", p.Frame{ID: "replayed-result-alias", Message: &result}); err != nil {
		t.Fatal(err)
	}
	view := readThread(t, s, task)
	if len(view.Entries) != 4 || view.Messages[0].State != "saved" || view.Messages[1].State != "completed" || view.Messages[2].State != "waiting" {
		t.Fatal("completion swallowed another message or duplicated reply", view)
	}
	second := claimThread(t, s, registration)
	if !strings.Contains(second.Input, "TOKEN-B") || !strings.Contains(second.Input, "保留 TOKEN-A 的决定") {
		t.Fatal("new session lost prior discussion", second.Input)
	}
	secondRun, _ := s.GetRun(testCtx, "p", second.Execution.RunID)
	if !slices.Contains(secondRun.ContextEntryIDs, b.ID) || !slices.Contains(secondRun.ContextEntryIDs, view.Messages[1].ReplyEntryID) || slices.Contains(firstRun.ContextEntryIDs, b.ID) {
		t.Fatal("context boundaries changed after dispatch", firstRun, secondRun)
	}
	finishThread(t, s, second, "已结合新增要求回应", p.Completed)
	board, err := s.Board(testCtx, "p")
	if err != nil || board.Cards[0].Status != "todo" || len(board.Cards[0].Runs) != 0 || board.Cards[0].LatestReport != nil || len(board.Approvals) != 0 {
		t.Fatal("discussion changed task business state", board, err)
	}
}

func TestDiscussionDoesNotHideDeliveryOrBlockFinalReview(t *testing.T) {
	s := openTest(t, ":memory:")
	task := planned(t, s, "p")
	registration := threadNode(t, s, "p")
	job, err := s.Dispatch(testCtx, "p", task.ID, "human")
	if err != nil {
		t.Fatal(err)
	}
	if err := s.RecordOutcome(testCtx, job.Run.ID, goodReport, ""); err != nil {
		t.Fatal(err)
	}
	before, _ := s.Board(testCtx, "p")
	report := before.Cards[1].LatestReport
	postThread(t, s, task, "explain", "解释已有交付", "worker-p")
	discussion := claimThread(t, s, registration)
	board, _ := s.Board(testCtx, "p")
	if !reflect.DeepEqual(before.Cards[1], board.Cards[1]) {
		t.Fatal("pending discussion hid latest business report", before.Cards[1], board.Cards[1])
	}
	if _, err := s.Review(testCtx, "p", task.ID, report.ID, "approved", "通过", "human"); err != nil {
		t.Fatal("discussion blocked review of completed delivery", err)
	}
	finishThread(t, s, discussion, `{"reply":"这里是执行判断的理由"}`, p.Completed)
	board, _ = s.Board(testCtx, "p")
	if board.Cards[1].Status != "done" || len(board.Cards[1].Runs) != 1 || board.Cards[1].LatestReport.ID != report.ID {
		t.Fatal("discussion changed accepted task", board.Cards[1])
	}
	postThread(t, s, task, "after-done", "再解释一个问题", "worker-p")
	afterDone := claimThread(t, s, registration)
	finishThread(t, s, afterDone, "已经验收后仍可讨论", p.Completed)
	view := readThread(t, s, task)
	if len(view.Messages) != 2 || view.Messages[1].State != "completed" {
		t.Fatal("completed tasks cannot continue discussion", view)
	}
	for _, kind := range []string{"report", "review", "response"} {
		if !slices.ContainsFunc(view.Entries, func(entry ThreadEntry) bool { return entry.Kind == kind }) {
			t.Fatalf("thread omitted %s", kind)
		}
	}
}

func TestRetryIdentitySurvivesCompletionAndPreservesFailedAttempt(t *testing.T) {
	s := openTest(t, ":memory:")
	task := setup(t, s, "p")
	registration := threadNode(t, s, "p")
	message := postThread(t, s, task, "ask", "请回应", "worker-p")
	first := claimThread(t, s, registration)
	finishThread(t, s, first, "", p.Failed)
	retry, err := s.RetryMessage(testCtx, "p", task.ID, message.ID, "retry-1", "human")
	if err != nil || retry.State != "waiting" || len(retry.Attempts) != 1 {
		t.Fatal(retry, err)
	}
	second := claimThread(t, s, registration)
	finishThread(t, s, second, `{"reply":"重试成功"}`, p.Completed)
	replayed, err := s.RetryMessage(testCtx, "p", task.ID, message.ID, "retry-1", "human")
	if err != nil || replayed.State != "completed" || len(replayed.Attempts) != 2 || replayed.Attempts[0].Error == nil {
		t.Fatal("lost reply acknowledgement created another execution", replayed, err)
	}
	if dispatch, err := s.Claim(testCtx, registration); err != nil || dispatch != nil {
		t.Fatal("idempotent retry dispatched again", dispatch, err)
	}
	if _, err := s.RetryMessage(testCtx, "p", task.ID, message.ID, "retry-2", "human"); code(err) != "conflict" {
		t.Fatal("completed response was retried", err)
	}
}

func TestUnknownDiscussionSurvivesRestartAndNeverAutomaticallyReexecutes(t *testing.T) {
	path := filepath.Join(t.TempDir(), "control.db")
	s := openTest(t, path)
	task := setup(t, s, "p")
	registration := threadNode(t, s, "p")
	message := postThread(t, s, task, "ask", "请回应", "worker-p")
	dispatch := claimThread(t, s, registration)
	response := p.ReconcileResponse{NodeID: "node", Observations: []p.Observation{{Cursor: p.Cursor{Execution: dispatch.Execution}, State: "unknown"}}}
	if err := s.Receive(testCtx, "node", p.Frame{ID: "unknown", Message: &response}); err != nil {
		t.Fatal(err)
	}
	postThread(t, s, task, "next", "后续消息", "worker-p")
	s.Close()
	s = openTest(t, path)
	view := readThread(t, s, task)
	if view.Messages[0].State != "unknown" || !strings.Contains(view.Messages[1].WaitingReason, "核查") {
		t.Fatal("unknown execution was hidden after restart", view)
	}
	if dispatch, err := s.Claim(testCtx, registration); err != nil || dispatch != nil {
		t.Fatal("uncertain response was submitted again", dispatch, err)
	}
	if _, err := s.RetryMessage(testCtx, "p", task.ID, message.ID, "retry", "human"); code(err) != "conflict" {
		t.Fatal("unknown response allowed a new attempt", err)
	}
}

func TestRestartMarksAnUnconfirmedResponseUnknownWithoutRequeueing(t *testing.T) {
	path := filepath.Join(t.TempDir(), "control.db")
	s := openTest(t, path)
	task := setup(t, s, "p")
	registration := threadNode(t, s, "p")
	postThread(t, s, task, "ask", "请回应", "worker-p")
	dispatch := claimThread(t, s, registration)
	s.Close()
	s = openTest(t, path)
	view := readThread(t, s, task)
	if view.Messages[0].State != "unknown" || !strings.Contains(view.Messages[0].WaitingReason, "重启") || view.Messages[0].Attempts[0].ID != dispatch.Execution.RunID {
		t.Fatal("restart guessed that an old response was still running", view)
	}
	if next, err := s.Claim(testCtx, registration); err != nil || next != nil {
		t.Fatal("restart recreated a response request", next, err)
	}
}

func TestOversizedThreadContextFailsOneRequestWithoutBlockingOtherTasks(t *testing.T) {
	s := openTest(t, ":memory:")
	task := setup(t, s, "p")
	registration := threadNode(t, s, "p")
	for index := 0; index < 9; index++ {
		postThread(t, s, task, string(rune('a'+index)), strings.Repeat("x", maxThreadText), "")
	}
	postThread(t, s, task, "ask", "请解释全部背景", "worker-p")
	other, err := s.CreateDemand(testCtx, "p", "另一项任务", "小背景", "human")
	if err != nil {
		t.Fatal(err)
	}
	postThread(t, s, other, "other", "可继续工作", "worker-p")
	if dispatch, err := s.Claim(testCtx, registration); err != nil || dispatch != nil {
		t.Fatal("oversized context should fail before dispatch", dispatch, err)
	}
	view := readThread(t, s, task)
	last := view.Messages[len(view.Messages)-1]
	if last.State != "failed" || !strings.Contains(last.WaitingReason, "512 KiB") {
		t.Fatal("oversized context did not become explicit failure", last)
	}
	dispatch := claimThread(t, s, registration)
	if dispatch.Execution.RunID == last.Attempts[0].ID || !strings.Contains(dispatch.Input, "可继续工作") {
		t.Fatal("oversized task blocked unrelated work", dispatch)
	}
}

func TestBusinessDispatchFreezesThreadAndRetainsPlanAndReviewSources(t *testing.T) {
	s := openTest(t, ":memory:")
	task := planned(t, s, "p")
	registration := threadNode(t, s, "p")
	board, _ := s.Board(testCtx, "p")
	demand := board.Cards[0].Task
	planThread := readThread(t, s, demand)
	if !slices.ContainsFunc(planThread.Entries, func(entry ThreadEntry) bool {
		return entry.Kind == "plan" && entry.Actor == "router-p" && entry.RunID == board.Cards[0].Runs[0].ID && strings.Contains(entry.Text, "验证通过")
	}) {
		t.Fatal("plan lost the Router, Run or acceptance criteria", planThread)
	}
	before := postThread(t, s, task, "before", "业务约定 BUSINESS-TOKEN", "")
	if _, err := s.Dispatch(testCtx, "p", task.ID, "human"); err != nil {
		t.Fatal(err)
	}
	dispatch := claimThread(t, s, registration)
	run, _ := s.GetRun(testCtx, "p", dispatch.Execution.RunID)
	if !strings.Contains(dispatch.Input, "BUSINESS-TOKEN") || !slices.Contains(run.ContextEntryIDs, before.ID) {
		t.Fatal("business execution ignored thread context", dispatch.Input, run)
	}
	late := postThread(t, s, task, "late", "只影响后续尝试 LATE-TOKEN", "")
	job, err := one[Job](testCtx, s.db, "select body from execution_request where run_id=?", run.ID)
	if err != nil || strings.Contains(job.Dispatch.Input, "LATE-TOKEN") {
		t.Fatal("later message changed an already frozen dispatch", job, err)
	}
	finishThread(t, s, dispatch, goodReport, p.Completed)
	board, _ = s.Board(testCtx, "p")
	report := board.Cards[1].LatestReport
	if _, err := s.Review(testCtx, "p", task.ID, report.ID, "rejected", "补充兼容性验证", "human"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Dispatch(testCtx, "p", task.ID, "human"); err != nil {
		t.Fatal(err)
	}
	next := claimThread(t, s, registration)
	nextRun, _ := s.GetRun(testCtx, "p", next.Execution.RunID)
	if !strings.Contains(next.Input, "补充兼容性验证") || !strings.Contains(next.Input, "实现完成") || !slices.Contains(nextRun.ContextEntryIDs, late.ID) || !slices.Contains(nextRun.ContextEntryIDs, "report:"+report.ID) {
		t.Fatal("next business attempt lost delivery, feedback or new messages", next.Input, nextRun)
	}
}

func TestOversizedEncodedFrameIsSettledBeforeDispatch(t *testing.T) {
	s := openTest(t, ":memory:")
	task := setup(t, s, "p")
	registration := threadNode(t, s, "p")
	large, err := json.Marshal(strings.Repeat("<", 1<<20))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.ConfigureAgent(testCtx, "p", "worker-p", "worker", "fake", "node", ".", "human", EngineSelection{Options: map[string]json.RawMessage{"large": large}}); err != nil {
		t.Fatal(err)
	}
	postThread(t, s, task, "ask", "小型输入", "worker-p")
	if dispatch, err := s.Claim(testCtx, registration); err != nil || dispatch != nil {
		t.Fatal("oversized encoded frame left the process", dispatch, err)
	}
	view := readThread(t, s, task)
	message := view.Messages[0]
	if message.State != "failed" || !strings.Contains(message.WaitingReason, "4 MiB") || message.Attempts[0].State != "failed" {
		t.Fatal("encoded size failure became unknown instead of a terminal error", message)
	}
	job, err := one[Job](testCtx, s.db, "select body from execution_request where run_id=?", message.Attempts[0].ID)
	if err != nil || job.Dispatch != nil || job.State != "settled" {
		t.Fatal("oversized frame was persisted as dispatched", job, err)
	}
}

func TestDiscussionPlainTextMayContainAJSONExample(t *testing.T) {
	s := openTest(t, ":memory:")
	task := setup(t, s, "p")
	registration := threadNode(t, s, "p")
	postThread(t, s, task, "ask", "给出一个配置示例", "worker-p")
	dispatch := claimThread(t, s, registration)
	text := `建议配置为 {"timeout":30}，然后重新验证。`
	finishThread(t, s, dispatch, text, p.Completed)
	view := readThread(t, s, task)
	if view.Messages[0].State != "completed" || view.Entries[len(view.Entries)-1].Text != text {
		t.Fatal("a JSON example inside a plain-text reply was mistaken for the reply envelope", view)
	}
}
