package project

import (
	"database/sql"
	"reflect"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func TestPostRevisionKeepsOriginalForReplayAndRefreshesViews(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project := threadProject(t, s)
	create := threadInput(project, "thread")
	detail, err := s.CreateThread(ctx, create)
	if err != nil {
		t.Fatal(err)
	}
	threadID := detail.Thread.ID
	postInput := CreatePostInput{ClientID: "post", Body: "Original body"}
	post, err := s.CreatePost(ctx, threadID, postInput)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.CloseThread(ctx, threadID); err != nil {
		t.Fatal(err)
	}
	var viewChanges []ViewChanges
	s.viewsChanged = func(change ViewChanges) { viewChanges = append(viewChanges, change) }
	editor := Author{Kind: "agent", ID: "router-" + testUser.ID, Name: "Christina"}
	edit := func(postID, body string) Post {
		t.Helper()
		var edited Post
		if err := s.change(ctx, func(tx *sql.Tx) error {
			thread, err := ownedThread(ctx, tx, threadID, testUser.ID)
			if err != nil {
				return err
			}
			edited, err = editPost(ctx, tx, thread, postID, body, editor)
			return err
		}); err != nil {
			t.Fatal(err)
		}
		return edited
	}
	edit(detail.Posts[0].ID, "Updated opening Post")
	first := edit(post.ID, "First revision")
	last := edit(post.ID, "Second revision @someone")
	if repeat := edit(post.ID, last.Body); !reflect.DeepEqual(repeat, last) {
		t.Fatalf("same body changed the edit: %+v %+v", last, repeat)
	}
	if last.ID != post.ID || last.Sequence != post.Sequence || last.Author != post.Author || last.CreatedAt != post.CreatedAt || last.EditedAt == "" || last.EditedBy == nil || *last.EditedBy != editor || last.Mention != nil || last.Work != nil {
		t.Fatal(last)
	}
	if len(viewChanges) != 3 {
		t.Fatalf("wanted three revision events, got %+v", viewChanges)
	}
	for _, change := range viewChanges {
		if _, found := change.ThreadIDs[threadID]; !change.Threads || !found {
			t.Fatalf("Thread list or detail did not change: %+v", change)
		}
	}
	if replayed, err := s.CreatePost(ctx, threadID, postInput); err != nil || !reflect.DeepEqual(replayed, post) {
		t.Fatal(replayed, err)
	}
	changed := postInput
	changed.Body = last.Body
	_, err = s.CreatePost(ctx, threadID, changed)
	requireCode(t, err, "conflict")
	if replayed, err := s.CreateThread(ctx, create); err != nil || replayed.Thread.ID != threadID || len(replayed.Posts) != 2 || replayed.Posts[0].Body != "Updated opening Post" || !reflect.DeepEqual(replayed.Posts[1], last) {
		t.Fatal(replayed, err)
	}
	summaries, err := s.Threads(ctx)
	if err != nil || len(summaries) != 1 || summaries[0].LastPost.ID != last.ID || summaries[0].LastPost.Excerpt != last.Body || summaries[0].LastPost.CreatedAt != post.CreatedAt {
		t.Fatal(summaries, err)
	}
	history, err := s.PostRevisions(ctx, threadID, post.ID)
	want := []PostRevision{
		{Body: post.Body, Author: post.Author, CreatedAt: post.CreatedAt},
		{Body: first.Body, Author: editor, CreatedAt: first.EditedAt},
		{Body: last.Body, Author: editor, CreatedAt: last.EditedAt},
	}
	if err != nil || !reflect.DeepEqual(history, want) {
		t.Fatal(history, err)
	}
	other, err := s.CreateThread(ctx, threadInput(project, "other"))
	if err != nil {
		t.Fatal(err)
	}
	_, err = s.PostRevisions(ctx, other.Thread.ID, post.ID)
	requireCode(t, err, "not_found")
}

func TestPostRevisionPreservesPendingQuestionAndItsReplyTarget(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	question := receivePost(t, s, "first-question", activePost(run, "question", "@你，请确认规格"))
	if question.PostID == "" || question.Failure != nil {
		t.Fatal(question)
	}
	accept(t, s, "final", final(run, "规格检查完成。"))
	stop := event(run, 4, p.StopReported)
	stop.Stop = provenStop()
	accept(t, s, "stopped", stop)
	threadID := detail.Thread.ID
	const revision = "请确认更新后的规格。"
	if err := s.change(ctx, func(tx *sql.Tx) error {
		_, err := editPost(ctx, tx, detail.Thread, question.PostID, revision, Author{Kind: "agent", ID: "router-" + testUser.ID, Name: "Christina"})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	list, err := s.Threads(ctx)
	if err != nil || len(list) != 1 || list[0].PendingQuestion == nil || list[0].PendingQuestion.ID != question.PostID || list[0].PendingQuestion.Excerpt != revision {
		t.Fatal(list, err)
	}
	loaded, err := s.Thread(ctx, threadID)
	if err != nil || len(loaded.Posts) != 3 || loaded.Posts[1].Body != revision || !loaded.Posts[1].NeedsReply || loaded.Posts[1].Mention == nil || loaded.Posts[1].Mention.Kind != "user" || loaded.Posts[1].Mention.ID != testUser.ID {
		t.Fatal(loaded, err)
	}
	answer, err := s.CreatePost(ctx, threadID, CreatePostInput{ClientID: "answer", ReplyToPostID: question.PostID, Body: "确认规格"})
	if err != nil || answer.ReplyToPostID != question.PostID || answer.Work == nil || answer.Work.SessionID != run.Dispatch.Execution.SessionID || answer.Work.ThreadAgentID != run.Dispatch.Execution.AgentID {
		t.Fatal(answer, err)
	}
}
