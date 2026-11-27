package project

import (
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

func routerToolRequest(run Run, action, operation, target, params string) p.ThreadToolRequest {
	return p.ThreadToolRequest{
		Execution: run.Dispatch.Execution, CommandID: run.Dispatch.CommandID,
		InstanceID: "instance-" + run.ID, Action: action, OperationID: operation, ThreadID: target, Params: json.RawMessage(params),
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
	create := routerToolRequest(run, "create_thread", "create", "", `{ "title":"Triage","tags":["issue"],"body":"请处理 <file>","mention":{"kind":"registered_agent","id":"`+registered.ID+`"}}`)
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
	follow := routerToolRequest(run, "publish_post", "continue", created.Thread.ID, `{"body":"继续","mention":{"kind":"thread_agent","id":"`+worker.ThreadAgentID+`"}}`)
	continued := toolValue[Post](t, s, follow)
	if continued.Work == nil || continued.Work.SessionID != worker.SessionID || continued.Mention == nil || continued.Mention.Kind != "thread_agent" {
		t.Fatal(continued)
	}
	follow.ThreadID = trigger.Thread.ID
	_, err := s.HandleThreadTool(ctx, follow)
	requireToolCode(t, err, "conflict")
	follow.OperationID = "outside-thread"
	_, err = s.HandleThreadTool(ctx, follow)
	requireToolCode(t, err, "forbidden")
	delete := routerToolRequest(run, "delete_thread", "delete", created.Thread.ID, "")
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
	request := routerToolRequest(run, "publish_post", "outside-project", outside.Thread.ID, `{"body":"尝试跨项目发帖"}`)
	_, err = s.HandleThreadTool(ctx, request)
	requireToolCode(t, err, "forbidden")
	loaded, err := s.Thread(ctx, outside.Thread.ID)
	if err != nil || len(loaded.Posts) != 1 {
		t.Fatal(loaded, err)
	}
}

func TestRouterPublishesNewWorkerWithPreparedContext(t *testing.T) {
	s := testStore(t, ":memory:")
	ctx := t.Context()
	project, router, source := activeRouter(t, s)
	registered := registeredMention(t, s, "helper")
	_, err := s.HandleThreadTool(ctx, routerToolRequest(router, "prepare_worker_context", "wrong-mode", "", `{}`))
	requireToolCode(t, err, "forbidden")

	target, err := s.CreateThread(ctx, CreateThreadInput{ClientID: "review-thread", ProjectID: project.ID, Title: "Review", Body: "交接原文"})
	if err != nil {
		t.Fatal(err)
	}
	selection := func(postID string) string {
		return `{"body":"请评审","mention":{"kind":"registered_agent","id":"` + registered.ID + `"},"workerContext":{"posts":[{"postId":"` + postID + `","revision":1}],"note":"核对交接内容"}}`
	}
	_, err = s.HandleThreadTool(ctx, routerToolRequest(router, "publish_post", "outside-context", target.Thread.ID, selection(source.Posts[0].ID)))
	requireToolCode(t, err, "not_found")
	published := toolValue[Post](t, s, routerToolRequest(router, "publish_post", "selected-context", target.Thread.ID, selection(target.Posts[0].ID)))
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
	request := routerToolRequest(run, "update_thread", "edit", thread.Thread.ID, `{"title":"Changed"}`)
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
	request := routerToolRequest(run, "close_thread", "close-busy", threadID, `{"finalBody":"确认关闭"}`)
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
	request.OperationID = "close-idle"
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
