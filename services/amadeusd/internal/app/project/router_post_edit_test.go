package project

import (
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func TestRouterPostEditPreservesOriginalWorkInput(t *testing.T) {
	s := testStore(t, ":memory:")
	ctx := testUserContext()
	project, router, source := activeRouter(t, s)
	target := executionThread(t, s, project, "worker-target")
	original := target.Posts[0]
	request := routerToolRequest(router, "edit_post", "edit-1", target.Thread.ID, `{"postId":"`+original.ID+`","body":"新版正文 @helper"}`)
	updated := toolValue[Post](t, s, request)
	replayed := toolValue[Post](t, s, request)
	if updated.EditedBy == nil || updated.EditedBy.ID != router.Dispatch.Execution.AgentID || updated.ID != original.ID || updated.Author != original.Author || updated.EditedAt != replayed.EditedAt {
		t.Fatal(updated, replayed)
	}
	request.ThreadID, request.OperationID = source.Thread.ID, "wrong-thread"
	_, err := s.HandleThreadTool(ctx, request)
	requireToolCode(t, err, "not_found")
	discussion := toolValue[threadDiscussion](t, s, routerToolRequest(router, "read_thread", "", target.Thread.ID, ""))
	if len(discussion.Posts) != 1 || discussion.Posts[0].Body != updated.Body {
		t.Fatal(discussion)
	}
	detail, err := s.Thread(ctx, target.Thread.ID)
	if err != nil || len(detail.Posts) != 1 || len(detail.ThreadAgents) != 1 || detail.Posts[0].Work.ID != original.Work.ID || *detail.Posts[0].Mention != *original.Mention {
		t.Fatal(detail, err)
	}
	versions, err := s.PostRevisions(ctx, target.Thread.ID, original.ID)
	if err != nil || len(versions) != 2 || versions[0].Body != original.Body || versions[1].Body != updated.Body || versions[1].Author.ID != router.Dispatch.Execution.AgentID {
		t.Fatal(versions, err)
	}
	result := terminal(router, 1, p.Completed)
	result.Handle = &p.SessionHandle{EngineID: "fake", SessionID: router.Dispatch.Execution.SessionID, NativeID: "router-history"}
	result.Stop = provenStop()
	accept(t, s, "router-done", &result)
	registration := p.Register{NodeID: "node", Name: "本机", Version: "test", MaxConcurrent: 1, Engines: []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: p.Capabilities{Resume: true, Interrupt: p.InterruptNone}}}}
	preparation := claim(t, s, registration)
	sent(t, s, preparation)
	if _, err := s.HandleThreadTool(ctx, routerToolRequest(preparation, "prepare_worker_context", "no-context", "", "{}")); err != nil {
		t.Fatal(err)
	}
	prepared := terminal(preparation, 1, p.Completed)
	prepared.Stop = provenStop()
	accept(t, s, "worker-context-prepared", &prepared)
	worker := claim(t, s, registration)
	input := inspectWorkerPrompt(t, worker.Dispatch.Input)
	if worker.WorkID != original.Work.ID || input.Trigger.Body != "\n"+original.Body+"\n" || len(input.Posts) != 0 {
		t.Fatal(worker.WorkID, input)
	}
	sent(t, s, worker)
	_, err = s.HandleThreadTool(ctx, routerToolRequest(worker, "edit_post", "worker-edit", target.Thread.ID, string(request.Params)))
	requireToolCode(t, err, "forbidden")
}
