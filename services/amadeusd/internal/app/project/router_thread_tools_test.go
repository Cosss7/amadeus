package project

import (
	"database/sql"
	"encoding/json"
	"errors"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func activeRouter(t *testing.T, s *projectFixture) (Project, Run, ThreadDetail) {
	t.Helper()
	ctx := t.Context()
	project, registration := executionProject(t, s)
	router, err := s.SetRouterAgent(ctx, RouterExecutionConfig{EngineID: "fake", Model: "router-model"})
	if err != nil {
		t.Fatal(err)
	}
	detail, err := s.CreateThread(ctx, CreateThreadInput{ClientID: "router-work", ProjectID: project.ID, Title: "Coordination", Body: "管理 Thread", Mention: &MentionInput{Kind: "router_agent", ID: router.ID}})
	if err != nil {
		t.Fatal(err)
	}
	run := claim(t, s, registration)
	sent(t, s, run)
	return project, run, detail
}

func TestRouterConfigurationChangeWaitsForResourceRelease(t *testing.T) {
	s := testStore(t, ":memory:")
	ctx := t.Context()
	_, run, _ := activeRouter(t, s)
	config := RouterExecutionConfig{EngineID: "fake", Model: "another-model"}
	accept(t, s, "result", terminal(run, 4, p.Completed))
	loaded, err := s.Run(ctx, run.ID)
	if err != nil || loaded.FinalPostID == "" || !loaded.CapacityHeld || !loaded.ThreadHeld {
		t.Fatal(loaded, err)
	}
	_, err = s.SetRouterAgent(ctx, config)
	var conflict *Error
	if !errors.As(err, &conflict) || conflict.Code != "conflict" {
		t.Fatalf("changed configuration before resource release: %v", err)
	}
	stop := event(run, 5, p.StopReported)
	stop.Stop = provenStop()
	accept(t, s, "stop", stop)
	if _, err := s.SetRouterAgent(ctx, config); err != nil {
		t.Fatal(err)
	}
}

func routerToolRequest(run Run, operation p.ThreadToolOperation, operationID, target string) p.ThreadToolRequest {
	return toolInputForRun(run, p.ThreadToolInput{Operation: operation, OperationID: operationID, ThreadID: target})
}

func toolInputForRun(run Run, input p.ThreadToolInput) p.ThreadToolRequest {
	return p.ThreadToolRequest{
		Execution: run.Dispatch.Execution, CommandID: run.Dispatch.CommandID,
		InstanceID: "instance-" + run.ID,
		Input:      input,
	}
}

func requireToolCode(t *testing.T, err error, expected string) {
	t.Helper()
	var failure *p.ThreadToolError
	if !errors.As(err, &failure) || failure.Code != expected {
		t.Fatalf("want tool error %s, got %v", expected, err)
	}
}

func toolValue[T any](t *testing.T, s *projectFixture, request p.ThreadToolRequest) T {
	t.Helper()
	var decoded T
	value, err := s.HandleThreadTool(t.Context(), request)
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &decoded); err != nil {
		t.Fatal(err)
	}
	return decoded
}

func TestRouterCreatesThreadAndDelegatesToNewAndExistingWorker(t *testing.T) {
	s := testStore(t, ":memory:")
	ctx := t.Context()
	project, run, trigger := activeRouter(t, s)
	registered := registeredMention(t, s, "helper")
	create := routerToolRequest(run, &p.CreateThread{
		Title: "Triage", Tags: []string{"issue"},
		PublishPost: p.PublishPost{Body: "请处理 <file>", Mention: registered},
	}, "create", "")
	type createdThread struct {
		Thread Thread `json:"thread"`
		Post   Post   `json:"post"`
	}
	created := toolValue[createdThread](t, s, create)
	replay := toolValue[createdThread](t, s, create)
	if created.Thread.ProjectID != project.ID || created.Thread.CreatorID != run.Dispatch.Execution.AgentID || len(created.Thread.Tags) != 1 || created.Post.Author.ID != run.Dispatch.Execution.AgentID || created.Post.Work == nil || replay.Post.ID != created.Post.ID {
		t.Fatal(created, replay)
	}
	worker := created.Post.Work
	follow := routerToolRequest(run, &p.PublishPost{
		Body: "继续", Mention: &p.MentionInput{Kind: "thread_agent", ID: worker.ThreadAgentID},
	}, "continue", created.Thread.ID)
	continued := toolValue[Post](t, s, follow)
	if continued.Work == nil || continued.Work.SessionID != worker.SessionID || continued.Mention == nil || continued.Mention.Kind != "thread_agent" {
		t.Fatal(continued)
	}
	follow.Input.ThreadID = trigger.Thread.ID
	_, err := s.HandleThreadTool(ctx, follow)
	requireToolCode(t, err, "conflict")
	follow.Input.OperationID = "outside-thread"
	_, err = s.HandleThreadTool(ctx, follow)
	requireToolCode(t, err, "forbidden")
	var unsupported p.ThreadToolInput
	if err := json.Unmarshal([]byte(`{"action":"delete_thread"}`), &unsupported); err != nil {
		t.Fatal(err)
	}
	unsupported.ThreadID, unsupported.OperationID = created.Thread.ID, "delete"
	delete := toolInputForRun(run, unsupported)
	_, err = s.HandleThreadTool(ctx, delete)
	requireToolCode(t, err, "forbidden")
	detail, err := s.Thread(ctx, created.Thread.ID)
	if err != nil || len(detail.Posts) != 2 || len(detail.ThreadAgents) != 1 {
		t.Fatal(detail, err)
	}
}

func TestRouterCannotWriteToAnotherProject(t *testing.T) {
	s := testStore(t, ":memory:")
	ctx := t.Context()
	_, run, _ := activeRouter(t, s)
	other, err := s.CreateProject(ctx, ProjectInput{Name: "Other", Path: "/other"})
	if err != nil {
		t.Fatal(err)
	}
	outside, err := s.CreateThread(ctx, CreateThreadInput{ClientID: "outside", ProjectID: other.ID, Title: "Other", Body: "另一个项目的讨论"})
	if err != nil {
		t.Fatal(err)
	}
	request := routerToolRequest(run, &p.PublishPost{Body: "尝试跨项目发帖"}, "outside-project", outside.Thread.ID)
	_, err = s.HandleThreadTool(ctx, request)
	requireToolCode(t, err, "forbidden")
	loaded, err := s.Thread(ctx, outside.Thread.ID)
	if err != nil || len(loaded.Posts) != 1 {
		t.Fatal(loaded, err)
	}
}

func TestRouterToolRejectsReuseOfAnOperationWithInvalidParameters(t *testing.T) {
	s := testStore(t, ":memory:")
	ctx := t.Context()
	_, run, trigger := activeRouter(t, s)
	const operationID = "invalid-publish"
	legacy := threadToolOperation{
		Input:   json.RawMessage(`{"action":"publish_post","threadId":"` + trigger.Thread.ID + `","params":{"body":4}}`),
		Failure: &Error{Code: "invalid_argument", Message: "body must be a string"},
	}
	if err := s.change(ctx, func(tx *sql.Tx) error {
		return save(ctx, tx, "insert into thread_tool_operation(run_id,operation_id,body) values(?,?,?)", legacy, run.ID, operationID)
	}); err != nil {
		t.Fatal(err)
	}
	invalid, err := (p.ThreadToolWire{
		Action: "publish_post", OperationID: operationID, ThreadID: trigger.Thread.ID, Params: json.RawMessage(`{"body":4}`),
	}).Decode()
	if err != nil {
		t.Fatal(err)
	}
	_, err = s.HandleThreadTool(ctx, toolInputForRun(run, invalid))
	requireToolCode(t, err, "invalid_argument")
	request := routerToolRequest(run, &p.PublishPost{Body: "修正正文"}, operationID, trigger.Thread.ID)
	_, err = s.HandleThreadTool(ctx, request)
	requireToolCode(t, err, "conflict")
	detail, err := s.Thread(ctx, trigger.Thread.ID)
	if err != nil || len(detail.Posts) != 1 {
		t.Fatal(detail, err)
	}
}

func TestRouterToolPersistsAndReplaysInvalidParameters(t *testing.T) {
	s := testStore(t, ":memory:")
	ctx := t.Context()
	_, run, trigger := activeRouter(t, s)
	const operationID = "invalid-publish"
	input, err := (p.ThreadToolWire{
		Action: "publish_post", OperationID: operationID, ThreadID: trigger.Thread.ID, Params: json.RawMessage(`{"body":4}`),
	}).Decode()
	if err != nil {
		t.Fatal(err)
	}
	_, first := s.HandleThreadTool(ctx, toolInputForRun(run, input))
	requireToolCode(t, first, "invalid_argument")
	flat, err := p.DecodeThreadToolArguments("publish_post", json.RawMessage(`{"threadId":"`+trigger.Thread.ID+`","body":4}`), true)
	if err != nil {
		t.Fatal(err)
	}
	flat.OperationID = operationID
	_, replay := s.HandleThreadTool(ctx, toolInputForRun(run, flat))
	requireToolCode(t, replay, "invalid_argument")
	if replay.Error() != first.Error() {
		t.Fatalf("replay returned %v, original decision was %v", replay, first)
	}
	_, err = s.HandleThreadTool(ctx, routerToolRequest(run, &p.PublishPost{Body: "不同请求"}, operationID, input.ThreadID))
	requireToolCode(t, err, "conflict")
	detail, err := s.Thread(ctx, input.ThreadID)
	if err != nil || len(detail.Posts) != 1 {
		t.Fatal(detail, err)
	}
}

func TestRouterPublishesNewWorkerWithPreparedContext(t *testing.T) {
	s := testStore(t, ":memory:")
	ctx := t.Context()
	project, router, source := activeRouter(t, s)
	registered := registeredMention(t, s, "helper")
	_, err := s.HandleThreadTool(ctx, routerToolRequest(router, &p.PrepareWorkerContext{}, "wrong-mode", ""))
	requireToolCode(t, err, "forbidden")

	target, err := s.CreateThread(ctx, CreateThreadInput{ClientID: "review-thread", ProjectID: project.ID, Title: "Review", Body: "交接原文"})
	if err != nil {
		t.Fatal(err)
	}
	selection := func(postID string) *p.PublishPost {
		return &p.PublishPost{
			Body: "请评审", Mention: registered,
			WorkerContext: &p.WorkerContextSelection{
				Posts: []p.WorkerContextPost{{PostID: postID, Revision: 1}}, Note: "核对交接内容",
			},
		}
	}
	_, err = s.HandleThreadTool(ctx, routerToolRequest(router, selection(source.Posts[0].ID), "outside-context", target.Thread.ID))
	requireToolCode(t, err, "not_found")
	published := toolValue[Post](t, s, routerToolRequest(router, selection(target.Posts[0].ID), "selected-context", target.Thread.ID))
	detail, err := s.Thread(ctx, target.Thread.ID)
	if err != nil || len(detail.Posts) != 2 || len(detail.ThreadAgents) != 1 || published.Work == nil {
		t.Fatal(detail, published, err)
	}
	workspace := pendingTestWorkspace(t, s, detail)
	if _, err := s.MarkWorkspaceDispatched(ctx, workspace); err != nil {
		t.Fatal(err)
	}
	if err := s.AcceptWorkspaceResult(ctx, "review-ready", workspaceResult(workspace, "ready")); err != nil {
		t.Fatal(err)
	}
	result := terminal(router, 1, p.Completed)
	result.Stop = provenStop()
	accept(t, s, "source-completed", &result)
	worker := claim(t, s, testExecutionCapacity{MaxConcurrent: 1, Engines: []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: p.Capabilities{Interrupt: p.InterruptNone}}}})
	prompt := inspectWorkerPrompt(t, worker.Dispatch.Input)
	if worker.WorkID != published.Work.ID || prompt.Trigger.ID != published.ID || len(prompt.Posts) != 1 || prompt.Posts[0].ID != target.Posts[0].ID || prompt.Note != "\n核对交接内容\n" {
		t.Fatal(worker.WorkID, prompt)
	}
}

func TestWorkerCannotMutateThreadThroughRouterTool(t *testing.T) {
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	thread := executionThread(t, s, project, "worker-thread")
	run := claim(t, s, registration)
	sent(t, s, run)
	request := routerToolRequest(run, &p.UpdateThread{Title: new("Changed")}, "edit", thread.Thread.ID)
	_, err := s.HandleThreadTool(t.Context(), request)
	requireToolCode(t, err, "forbidden")
}

func TestRouterClosesTriggerThreadWithExactlyOneFinalReply(t *testing.T) {
	s := testStore(t, ":memory:")
	ctx := t.Context()
	_, run, trigger := activeRouter(t, s)
	threadID := trigger.Thread.ID
	pending, err := s.CreatePost(ctx, threadID, CreatePostInput{ClientID: "pending", Body: "还有工作", Mention: registeredMention(t, s, "helper")})
	if err != nil {
		t.Fatal(err)
	}
	request := routerToolRequest(run, &p.CloseThread{FinalBody: "确认关闭"}, "close-busy", threadID)
	_, err = s.HandleThreadTool(ctx, request)
	requireToolCode(t, err, "conflict")
	detail, err := s.Thread(ctx, threadID)
	if err != nil || detail.Thread.ClosedAt != "" || len(detail.Posts) != 2 {
		t.Fatal(detail, err)
	}
	if _, err := s.CancelQueuedWork(ctx, threadID, pending.Work.ID); err != nil {
		t.Fatal(err)
	}
	_, err = s.HandleThreadTool(ctx, request)
	requireToolCode(t, err, "conflict")
	request.Input.OperationID = "close-idle"
	if closed := toolValue[Thread](t, s, request); closed.ClosedAt == "" {
		t.Fatal(closed)
	}
	result := terminal(run, 1, p.Completed)
	result.Output, result.Stop = "第二条最终回复", provenStop()
	accept(t, s, "router-completed", &result)
	detail, err = s.Thread(ctx, threadID)
	if err != nil || len(detail.Posts) != 3 || detail.Posts[2].Body != "确认关闭" || detail.Posts[2].Author.ID != run.Dispatch.Execution.AgentID || detail.Posts[0].Work.State != "completed" {
		t.Fatal(detail, err)
	}
	_, err = s.CreatePost(ctx, threadID, CreatePostInput{ClientID: "closed", Body: "新回复"})
	requireCode(t, err, "conflict")
	if _, err := s.ReopenThread(ctx, threadID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.CreatePost(ctx, threadID, CreatePostInput{ClientID: "reopened", Body: "继续讨论"}); err != nil {
		t.Fatal(err)
	}
}
