package app

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/Cosss7/amadeus/services/amadeusd/internal/app/project"
)

func registeredAgentTarget(id string) *project.MentionInput {
	return &project.MentionInput{Kind: "registered_agent", ID: id}
}

func threadAgentTarget(id string) *project.MentionInput {
	return &project.MentionInput{Kind: "thread_agent", ID: id}
}

func TestThreadAPITransactionsAndReadOnlyAuthors(t *testing.T) {
	store, server, user := testAPI(t)
	ctx := project.WithUser(context.Background(), user)
	p, err := store.CreateProject(ctx, project.ProjectInput{Name: "A", NodeID: LocalNodeID, Path: "/repo"})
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
	var literal project.Post
	call(t, server, "POST", endpoint, `{"clientId":"literal","body":"@dsh 开始"}`, 201, &literal)
	if literal.Body != "@dsh 开始" || literal.Work != nil || literal.Mention != nil {
		t.Fatal("ordinary mention text triggered work", literal)
	}
	var saved project.ThreadDetail
	call(t, server, "GET", "/api/threads/"+detail.Thread.ID, "", 200, &saved)
	if len(saved.Posts) != 3 || saved.Posts[0].ID != detail.Posts[0].ID || saved.Posts[1].ID != post.ID || saved.Posts[2].ID != literal.ID {
		t.Fatal(saved)
	}
	if saved.Posts[1].Author.Name != "你" || saved.Posts[1].Author.ID != user.ID {
		t.Fatal("author came from input", saved.Posts[1].Author)
	}
	call(t, server, "GET", "/api/threads/missing", "", 404, nil)
	call(t, server, "POST", "/api/threads/missing/posts", `{"clientId":"new","body":"消息"}`, 404, nil)
}

func TestMentionAPIKeepsThreadAgentBindingsAndCannotForgeAgentAuthors(t *testing.T) {
	store, server, user := testAPIUnconfigured(t)
	ctx := project.WithUser(context.Background(), user)
	registered, err := store.CreateAgent(ctx, project.AgentInput{Name: "dsh", EngineID: "dsh", NodeID: LocalNodeID})
	if err != nil {
		t.Fatal(err)
	}
	call(t, server, "PUT", "/api/router-agent", `{"registeredAgentId":"`+registered.ID+`"}`, 200, nil)
	p, err := store.CreateProject(ctx, project.ProjectInput{Name: "A", NodeID: LocalNodeID, Path: "/repo"})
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
	input := project.CreateThreadInput{ClientID: "invitation", Title: "邀请与接续", ProjectID: p.ID, Body: "开始工作", Mention: registeredAgentTarget(registered.ID)}
	var created project.ThreadDetail
	call(t, server, "POST", "/api/threads", jsonBody(input), 201, &created)
	if len(created.ThreadAgents) != 1 || len(created.Posts) != 1 {
		t.Fatal(created)
	}
	threadAgent := created.ThreadAgents[0]
	first := created.Posts[0]
	if first.Mention == nil || first.Mention.Kind != "registered_agent" || first.Mention.ID != registered.ID || first.Work == nil || first.Work.ThreadAgentID != threadAgent.ID || first.Work.SessionID != threadAgent.SessionID || first.Work.State != "queued" {
		t.Fatal(first, threadAgent)
	}
	var repeated project.ThreadDetail
	call(t, server, "POST", "/api/threads", jsonBody(input), 201, &repeated)
	if len(repeated.ThreadAgents) != 1 || len(repeated.Posts) != 1 || repeated.Posts[0].Work == nil || repeated.Posts[0].Work.ID != first.Work.ID {
		t.Fatal("replay duplicated an invitation", repeated)
	}
	var sameName project.RegisteredAgent
	call(t, server, "POST", "/api/agents", jsonBody(map[string]string{"name": threadAgent.Name, "engineId": "dsh"}), 201, &sameName)
	conflict := input
	conflict.Mention = registeredAgentTarget(sameName.ID)
	call(t, server, "POST", "/api/threads", jsonBody(conflict), 409, nil)
	endpoint := "/api/threads/" + created.Thread.ID + "/posts"
	continuation := project.CreatePostInput{ClientID: "continue", Body: "补充要求", Mention: threadAgentTarget(threadAgent.ID)}
	var continued project.Post
	call(t, server, "POST", endpoint, jsonBody(continuation), 201, &continued)
	if continued.Mention == nil || continued.Mention.Kind != "thread_agent" || continued.Mention.ID != threadAgent.ID || continued.Work == nil || continued.Work.SessionID != threadAgent.SessionID || continued.Work.Sequence != 2 {
		t.Fatal(continued)
	}
	continuation.Mention = registeredAgentTarget(sameName.ID)
	call(t, server, "POST", endpoint, jsonBody(continuation), 409, nil)
	var invited project.Post
	call(t, server, "POST", endpoint, jsonBody(project.CreatePostInput{ClientID: "invite-again", Body: input.Body, Mention: registeredAgentTarget(sameName.ID)}), 201, &invited)
	if invited.Mention == nil || invited.Mention.ID != sameName.ID || invited.Mention.Name != threadAgent.Name || invited.Work == nil || invited.Work.ThreadAgentID == threadAgent.ID || invited.Work.SessionID == threadAgent.SessionID || invited.Work.Sequence != 3 {
		t.Fatal(invited)
	}
	call(t, server, "POST", endpoint, `{"clientId":"forged","body":"冒充 Thread Agent","threadAgentId":"`+threadAgent.ID+`"}`, 400, nil)
	call(t, server, "POST", endpoint, `{"clientId":"invalid","body":"正文","mention":{"kind":"thread_agent","id":"`+threadAgent.ID+`","name":"伪造目标"}}`, 400, nil)
	var saved project.ThreadDetail
	call(t, server, "GET", "/api/threads/"+created.Thread.ID, "", 200, &saved)
	if len(saved.ThreadAgents) != 2 || len(saved.Posts) != 3 || saved.ThreadAgents[0].ID != threadAgent.ID || saved.ThreadAgents[0].SessionID != threadAgent.SessionID {
		t.Fatal(saved)
	}
	var agents []project.RegisteredAgent
	call(t, server, "GET", "/api/agents", "", 200, &agents)
	if len(agents) != 2 || agents[0].ID != registered.ID || agents[1].ID != sameName.ID {
		t.Fatal("invitations changed registration records", agents)
	}
}
