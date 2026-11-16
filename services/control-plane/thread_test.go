package main

import (
	"context"
	"testing"

	"github.com/Cosss7/tina/services/control-plane/internal/project"
)

func TestThreadAPITransactionsAndReadOnlyAuthors(t *testing.T) {
	store, server := testAPI(t)
	p, err := store.CreateProject(context.Background(), project.ProjectInput{Name: "A", Repository: "/repo", NodeID: "offline"})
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
	if saved.Posts[1].Author.Name != "你" || saved.Posts[1].Author.ID != project.LocalUser {
		t.Fatal("author came from input", saved.Posts[1].Author)
	}
	call(t, server, "GET", "/api/threads/missing", "", 404, nil)
	call(t, server, "POST", "/api/threads/missing/posts", `{"clientId":"new","body":"消息"}`, 404, nil)
}
