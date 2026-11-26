package project

import (
	"reflect"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func TestThreadManagementRetainsCreateAndPostReplays(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project := threadProject(t, s)
	input := threadInput(project, "create")
	input.Tags = []string{" front end ", "triage", "front end"}
	detail, err := s.CreateThread(ctx, input)
	if err != nil || !reflect.DeepEqual(detail.Thread.Tags, []string{"front end", "triage"}) {
		t.Fatal(detail.Thread, err)
	}
	threadID := detail.Thread.ID
	postInput := CreatePostInput{ClientID: "post", Body: "Before the close"}
	post, err := s.CreatePost(ctx, threadID, postInput)
	if err != nil {
		t.Fatal(err)
	}
	var changes []ViewChanges
	s.viewsChanged = func(change ViewChanges) { changes = append(changes, change) }
	closed, err := s.CloseThread(ctx, threadID)
	if err != nil || closed.ClosedAt == "" {
		t.Fatal(closed, err)
	}
	if repeat, err := s.CloseThread(ctx, threadID); err != nil || repeat.ClosedAt != closed.ClosedAt {
		t.Fatal(repeat, err)
	}
	if repeat, err := s.CreatePost(ctx, threadID, postInput); err != nil || repeat.ID != post.ID {
		t.Fatal(repeat, err)
	}
	_, err = s.CreatePost(ctx, threadID, CreatePostInput{ClientID: "post-after-close", Body: "Wait for the reopen"})
	requireCode(t, err, "conflict")

	title := " 新标题 "
	tags := []string{}
	updated, err := s.UpdateThread(ctx, threadID, ThreadUpdate{Title: &title, Tags: &tags})
	if err != nil || updated.Title != "新标题" || len(updated.Tags) != 0 || updated.ClosedAt != closed.ClosedAt {
		t.Fatal(updated, err)
	}
	replayed, err := s.CreateThread(ctx, input)
	if err != nil || !reflect.DeepEqual(replayed.Thread, updated) || len(replayed.Posts) != 2 {
		t.Fatal(replayed, err)
	}
	changedInput := input
	changedInput.Title = updated.Title
	_, err = s.CreateThread(ctx, changedInput)
	requireCode(t, err, "conflict")
	if len(changes) != 2 {
		t.Fatalf("wanted close and metadata updates, got %+v", changes)
	}
	for _, change := range changes {
		if _, found := change.ThreadIDs[threadID]; !change.Threads || !found {
			t.Fatalf("Thread list or detail did not change: %+v", change)
		}
	}

	if reopened, err := s.ReopenThread(ctx, threadID); err != nil || reopened.ClosedAt != "" {
		t.Fatal(reopened, err)
	}
	if after, err := s.CreatePost(ctx, threadID, CreatePostInput{ClientID: "post-after-close", Body: "After the reopen"}); err != nil || after.Sequence != 3 {
		t.Fatal(after, err)
	}
}

func TestThreadCloseChecksWorkAndDefersPendingQuestions(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	threadID := detail.Thread.ID
	_, err := s.CloseThread(ctx, threadID)
	requireCode(t, err, "conflict")
	run := claim(t, s, registration)
	sent(t, s, run)
	question := receivePost(t, s, "first-question", activePost(run, "question", "@你，请确认规格"))
	if question.PostID == "" || question.Failure != nil {
		t.Fatal(question)
	}
	accept(t, s, "final", final(run, "规格检查完成。"))
	_, err = s.CloseThread(ctx, threadID)
	requireCode(t, err, "conflict")
	stop := event(run, 4, p.StopReported)
	stop.Stop = provenStop()
	accept(t, s, "stopped", stop)
	if _, err := s.CloseThread(ctx, threadID); err != nil {
		t.Fatal(err)
	}
	assertPending := func(want bool) {
		t.Helper()
		list, err := s.Threads(ctx)
		if err != nil || len(list) != 1 || (list[0].PendingQuestion != nil) != want {
			t.Fatal(list, err)
		}
		loaded, err := s.Thread(ctx, threadID)
		if err != nil || len(loaded.Posts) != 3 || loaded.Posts[1].ID != question.PostID || loaded.Posts[1].NeedsReply != want {
			t.Fatal(loaded, err)
		}
	}
	assertPending(false)
	answer := CreatePostInput{ClientID: "answer", ReplyToPostID: question.PostID, Body: "同意规格"}
	_, err = s.CreatePost(ctx, threadID, answer)
	requireCode(t, err, "conflict")
	if _, err := s.ReopenThread(ctx, threadID); err != nil {
		t.Fatal(err)
	}
	assertPending(true)
	if _, err := s.CreatePost(ctx, threadID, answer); err != nil {
		t.Fatal(err)
	}
}
