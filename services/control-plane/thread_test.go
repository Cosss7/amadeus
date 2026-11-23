package main

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/Cosss7/amadeus/services/control-plane/internal/project"
)

func TestThreadAPITransactionsAndReadOnlyAuthors(t *testing.T) {
	store, server, user := testAPI(t)
	ctx := project.WithUser(context.Background(), user)
	node, err := store.CreateNode(ctx, "Offline")
	if err != nil {
		t.Fatal(err)
	}
	p, err := store.CreateProject(ctx, project.ProjectInput{Name: "A", Repository: "/repo", NodeID: node.NodeID})
	if err != nil {
		t.Fatal(err)
	}
	var detail project.ThreadDetail
	call(t, server, "POST", "/api/threads", `{"clientId":"create-1","title":"标题","projectId":"`+p.ID+`","body":"首条正文"}`, 201, &detail)
	for _, body := range []string{
		`{"clientId":"invalid","title":"  ","projectId":"` + p.ID + `","body":"内容"}`,
		`{"clientId":"invalid","title":"标题","projectId":"` + p.ID + `","body":"   "}`,
		`{"clientId":"invalid","title":"标题","projectId":"` + p.ID + `","body":"正文","author":{"id":"forged"}}`,
	} {
		call(t, server, "POST", "/api/threads", body, 400, nil)
	}
	var threads []project.ThreadSummary
	call(t, server, "GET", "/api/threads", "", 200, &threads)
	if len(threads) != 1 || threads[0].ID != detail.Thread.ID || threads[0].ProjectName != p.Name {
		t.Fatal(threads)
	}
	var post project.Post
	endpoint := "/api/threads/" + detail.Thread.ID + "/posts"
	call(t, server, "POST", endpoint, `{"clientId":"post-1","body":"继续交流"}`, 201, &post)
	var duplicate project.Post
	call(t, server, "POST", endpoint, `{"clientId":"post-1","body":"继续交流"}`, 201, &duplicate)
	if post.ID != duplicate.ID || post.Sequence != duplicate.Sequence {
		t.Fatal("post replay created another post")
	}
	call(t, server, "POST", endpoint, `{"clientId":"post-1","body":"冲突内容"}`, 409, nil)
	call(t, server, "POST", endpoint, `{"clientId":"forged","body":"伪造作者","authorId":"agent"}`, 400, nil)
	call(t, server, "POST", endpoint, `{"clientId":"invalid","body":"@dsh 开始"}`, 400, nil)
	var saved project.ThreadDetail
	call(t, server, "GET", "/api/threads/"+detail.Thread.ID, "", 200, &saved)
	if len(saved.Posts) != 2 || saved.Posts[0].ID != detail.Posts[0].ID || saved.Posts[1].ID != post.ID {
		t.Fatal(saved)
	}
	if saved.Posts[1].Author.Name != "你" || saved.Posts[1].Author.ID != user.ID {
		t.Fatal("author came from input", saved.Posts[1].Author)
	}
	call(t, server, "GET", "/api/threads/missing", "", 404, nil)
	call(t, server, "POST", "/api/threads/missing/posts", `{"clientId":"new","body":"消息"}`, 404, nil)
}

func TestMentionAPIKeepsParticipantBindingsAndCannotForgeAgentAuthors(t *testing.T) {
	store, server, user := testAPI(t)
	ctx := project.WithUser(context.Background(), user)
	registered, err := store.CreateAgent(ctx, project.AgentInput{Name: "dsh", EngineID: "dsh"})
	if err != nil {
		t.Fatal(err)
	}
	node, err := store.CreateNode(ctx, "Offline")
	if err != nil {
		t.Fatal(err)
	}
	p, err := store.CreateProject(ctx, project.ProjectInput{Name: "A", Repository: "/repo", NodeID: node.NodeID})
	if err != nil {
		t.Fatal(err)
	}
	jsonBody := func(value any) string {
		t.Helper()
		body, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		return string(body)
	}
	input := project.CreateThreadInput{ClientID: "invitation", Title: "邀请与接续", ProjectID: p.ID, Body: "@dsh 开始工作"}
	var created project.ThreadDetail
	call(t, server, "POST", "/api/threads", jsonBody(input), 201, &created)
	if len(created.Participants) != 1 || len(created.Posts) != 1 {
		t.Fatal(created)
	}
	participant := created.Participants[0]
	first := created.Posts[0]
	if first.Mention == nil || first.Mention.Kind != "registered_agent" || first.Mention.ID != registered.ID || first.Work == nil || first.Work.ParticipantID != participant.ID || first.Work.SessionID != participant.SessionID || first.Work.State != "queued" {
		t.Fatal(first, participant)
	}
	var repeated project.ThreadDetail
	call(t, server, "POST", "/api/threads", jsonBody(input), 201, &repeated)
	if len(repeated.Participants) != 1 || len(repeated.Posts) != 1 || repeated.Posts[0].Work == nil || repeated.Posts[0].Work.ID != first.Work.ID {
		t.Fatal("replay duplicated an invitation", repeated)
	}
	endpoint := "/api/threads/" + created.Thread.ID + "/posts"
	var continued project.Post
	call(t, server, "POST", endpoint, jsonBody(project.CreatePostInput{ClientID: "continue", Body: "@" + participant.Name + " 补充要求"}), 201, &continued)
	if continued.Mention == nil || continued.Mention.Kind != "participant" || continued.Mention.ID != participant.ID || continued.Work == nil || continued.Work.SessionID != participant.SessionID || continued.Work.Sequence != 2 {
		t.Fatal(continued)
	}
	var invited project.Post
	call(t, server, "POST", endpoint, jsonBody(project.CreatePostInput{ClientID: "invite-again", Body: input.Body}), 201, &invited)
	if invited.Work == nil || invited.Work.ParticipantID == participant.ID || invited.Work.SessionID == participant.SessionID || invited.Work.Sequence != 3 {
		t.Fatal(invited)
	}
	call(t, server, "POST", endpoint, `{"clientId":"forged","body":"冒充参与者","participantId":"`+participant.ID+`"}`, 400, nil)
	call(t, server, "POST", endpoint, `{"clientId":"multiple","body":"@dsh @dsh"}`, 400, nil)
	call(t, server, "POST", "/api/agents", jsonBody(project.AgentInput{Name: participant.Name, EngineID: "dsh"}), 409, nil)
	var saved project.ThreadDetail
	call(t, server, "GET", "/api/threads/"+created.Thread.ID, "", 200, &saved)
	if len(saved.Participants) != 2 || len(saved.Posts) != 3 || saved.Participants[0].ID != participant.ID || saved.Participants[0].SessionID != participant.SessionID {
		t.Fatal(saved)
	}
	var agents []project.RegisteredAgent
	call(t, server, "GET", "/api/agents", "", 200, &agents)
	if len(agents) != 1 || agents[0].ID != registered.ID {
		t.Fatal("invitations changed registration records", agents)
	}
}
