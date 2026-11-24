package collaboration

import (
	"context"
	"testing"

	"github.com/Cosss7/amadeus/services/amadeusd/internal/collaboration/project"
)

func TestQueuedCancellationAPIKeepsPostAndParticipantAddress(t *testing.T) {
	store, server, user := testAPI(t)
	ctx := project.WithUser(context.Background(), user)
	node, err := store.CreateNode(ctx, "Offline")
	if err != nil {
		t.Fatal(err)
	}
	agent, err := store.CreateAgent(ctx, project.AgentInput{Name: "dsh", EngineID: "dsh", NodeID: node.NodeID})
	if err != nil {
		t.Fatal(err)
	}
	configured, err := store.CreateProject(ctx, project.ProjectInput{Name: "A"})
	if err != nil {
		t.Fatal(err)
	}
	thread, err := store.CreateThread(ctx, project.CreateThreadInput{ClientID: "first", Title: "取消一项", ProjectID: configured.ID, Body: "等待执行", Mention: registeredAgentTarget(agent.ID)})
	if err != nil {
		t.Fatal(err)
	}
	other, err := store.CreateThread(ctx, project.CreateThreadInput{ClientID: "other", Title: "另一条", ProjectID: configured.ID, Body: "普通交流"})
	if err != nil {
		t.Fatal(err)
	}
	original := thread.Posts[0].Work
	endpoint := "/api/threads/" + thread.Thread.ID + "/works/" + original.ID + "/cancel"
	call(t, server, "POST", "/api/threads/"+other.Thread.ID+"/works/"+original.ID+"/cancel", `{}`, 404, nil)
	for _, body := range []string{`null`, `[]`, `{"author":"other"}`, `{} {}`} {
		call(t, server, "POST", endpoint, body, 400, nil)
	}
	var cancelled, repeated project.Work
	call(t, server, "POST", endpoint, `{}`, 200, &cancelled)
	call(t, server, "POST", endpoint, " \n{} \t", 200, &repeated)
	if cancelled.State != "cancelled" || repeated.ID != original.ID || repeated.State != "cancelled" || cancelled.SessionID != original.SessionID {
		t.Fatal(cancelled, repeated)
	}
	var detail project.ThreadDetail
	call(t, server, "GET", "/api/threads/"+thread.Thread.ID, "", 200, &detail)
	if len(detail.Posts) != 1 || detail.Posts[0].ID != thread.Posts[0].ID || detail.Posts[0].Work.State != "cancelled" || len(detail.Participants) != 1 {
		t.Fatal(detail)
	}
	var continuation project.Post
	call(t, server, "POST", "/api/threads/"+thread.Thread.ID+"/posts", `{"clientId":"continue","body":"继续原参与者","mention":{"kind":"participant","id":"`+original.ParticipantID+`"}}`, 201, &continuation)
	if continuation.Work == nil || continuation.Work.ID == original.ID || continuation.Work.SessionID != original.SessionID || continuation.Work.ParticipantID != original.ParticipantID || continuation.Work.State != "queued" {
		t.Fatal("cancel changed the participant address", continuation)
	}
	call(t, server, "POST", "/api/threads/"+thread.Thread.ID+"/works/missing/cancel", `{}`, 404, nil)
}
