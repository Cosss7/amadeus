package project

import (
	"errors"
	"path/filepath"
	"reflect"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func TestAgentQuestionsStayPendingUntilExplicitReply(t *testing.T) {
	ctx := testUserContext()
	filename := filepath.Join(t.TempDir(), "questions.db")
	s := testStore(t, filename)
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	threadID := detail.Thread.ID
	run := claim(t, s, registration)
	sent(t, s, run)
	request := activePost(run, "question", "@你，请选择颜色")
	question := receivePost(t, s, "first-question", request)
	if question.PostID == "" || question.Failure != nil {
		t.Fatal(question)
	}
	result := final(run, "@你，请确认规格")
	accept(t, s, "final-question", result)
	accept(t, s, "final-question-repeat", result)
	stop := event(run, 4, p.StopReported)
	stop.Stop = provenStop()
	accept(t, s, "stopped", stop)
	other, err := s.CreateThread(ctx, CreateThreadInput{ClientID: "later", Title: "later", ProjectID: project.ID, Body: "较新的 Thread"})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = testStore(t, filename)
	assertPending := func(postID string) {
		t.Helper()
		summaries, err := s.Threads(ctx)
		if err != nil || len(summaries) != 2 || summaries[0].ID != threadID ||
			summaries[0].PendingQuestion == nil || summaries[0].PendingQuestion.ID != postID || summaries[1].PendingQuestion != nil {
			t.Fatal(summaries, err)
		}
	}
	assertPending(question.PostID)
	loaded, err := s.Thread(ctx, threadID)
	if err != nil || len(loaded.Posts) != 3 || loaded.Posts[1].ID != question.PostID {
		t.Fatal(loaded, err)
	}
	for _, post := range loaded.Posts[1:] {
		if !post.NeedsReply || post.Mention == nil || post.Mention.Kind != "user" || post.Mention.ID != testUser.ID || post.Work != nil {
			t.Fatal(post)
		}
	}
	otherQuestionID := loaded.Posts[2].ID
	reply := CreatePostInput{ClientID: "answer", ReplyToPostID: question.PostID, Body: "用蓝色"}
	if _, err := s.CreatePost(ctx, other.Thread.ID, reply); err == nil {
		t.Fatal("answered from a different Thread")
	}
	invalid := reply
	invalid.Body = " "
	if _, err := s.CreatePost(ctx, threadID, invalid); err == nil {
		t.Fatal("accepted an empty answer")
	}
	assertPending(question.PostID)
	answer, err := s.CreatePost(ctx, threadID, reply)
	if err != nil || answer.ReplyToPostID != question.PostID || answer.Mention == nil || answer.Work == nil ||
		answer.Mention.ID != run.Dispatch.Execution.AgentID || answer.Work.SessionID != run.Dispatch.Execution.SessionID {
		t.Fatal(answer, err)
	}
	if replay, err := s.CreatePost(ctx, threadID, reply); err != nil || !reflect.DeepEqual(answer, replay) {
		t.Fatal(replay, err)
	}
	changed := reply
	changed.ReplyToPostID = otherQuestionID
	var conflict *Error
	if _, err := s.CreatePost(ctx, threadID, changed); !errors.As(err, &conflict) || conflict.Code != "conflict" {
		t.Fatal("one submission answered a different question", err)
	}
	repeated := reply
	repeated.ClientID = "repeat-answer"
	if _, err := s.CreatePost(ctx, threadID, repeated); !errors.As(err, &conflict) || conflict.Code != "conflict" {
		t.Fatal("same question answered by another submission", err)
	}
	receivePost(t, s, "replay-first-question", request)
	assertPending(otherQuestionID)
	loaded, err = s.Thread(ctx, threadID)
	if err != nil || len(loaded.Posts) != 4 || loaded.Posts[1].NeedsReply || !loaded.Posts[2].NeedsReply || len(loaded.Participants) != 1 {
		t.Fatal(loaded, err)
	}
	resumed := claim(t, s, registration)
	if resumed.WorkID != answer.Work.ID || !reflect.DeepEqual(resumed.Dispatch.Resume, result.Handle) {
		t.Fatal(resumed)
	}
	if _, err := s.CreatePost(ctx, threadID, CreatePostInput{ClientID: "second-answer", ReplyToPostID: otherQuestionID, Body: "同意规格"}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.CreatePost(ctx, other.Thread.ID, CreatePostInput{ClientID: "new-update", Body: "最后一条消息"}); err != nil {
		t.Fatal(err)
	}
	summaries, err := s.Threads(ctx)
	if err != nil || len(summaries) != 2 || summaries[0].ID != other.Thread.ID || summaries[1].ID != threadID || summaries[1].PendingQuestion != nil {
		t.Fatal(summaries, err)
	}
}

func TestAgentQuestionAliasDoesNotOverrideExistingRegistration(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	registerThreadAgent(t, s, testUser.DisplayName, "")
	detail := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)

	receivePost(t, s, "call-agent", activePost(run, "call-agent", "@你 请评审"))
	receivePost(t, s, "ask-user", activePost(run, "ask-user", "@你-2，请选择版本"))
	detail, err := s.Thread(ctx, detail.Thread.ID)
	if err != nil || len(detail.Posts) != 3 || detail.Posts[1].Work == nil || detail.Posts[1].NeedsReply ||
		!detail.Posts[2].NeedsReply || detail.Posts[2].Work != nil {
		t.Fatal(detail, err)
	}
}
