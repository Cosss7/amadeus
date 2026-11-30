package project

import (
	"errors"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func TestThreadToolAllowsProjectReadsForEitherRole(t *testing.T) {
	s := testStore(t, ":memory:")
	ctx := t.Context()
	project, registration := executionProject(t, s)
	workerThread := executionThread(t, s, project, "worker")
	other, err := s.CreateProject(ctx, ProjectInput{Name: "Other", Path: "/other"})
	if err != nil {
		t.Fatal(err)
	}
	router, err := s.SetRouterAgent(ctx, RouterExecutionConfig{EngineID: "fake"})
	if err != nil {
		t.Fatal(err)
	}
	routerThread, err := s.CreateThread(ctx, CreateThreadInput{ClientID: "router", ProjectID: project.ID, Title: "Router", Body: "背景", Mention: &MentionInput{Kind: "router_agent", ID: router.ID}})
	if err != nil {
		t.Fatal(err)
	}
	outside, err := s.CreateThread(ctx, CreateThreadInput{ClientID: "outside", ProjectID: other.ID, Title: "Other", Body: "私有讨论"})
	if err != nil {
		t.Fatal(err)
	}
	registration.MaxConcurrent = 2
	for _, target := range []ThreadDetail{routerThread, workerThread} {
		run := claim(t, s, registration)
		sent(t, s, run)
		request := p.ThreadToolRequest{
			Execution: run.Dispatch.Execution, CommandID: run.Dispatch.CommandID, InstanceID: "instance",
			Input: p.ThreadToolInput{Operation: &p.ReadThread{}, ThreadID: target.Thread.ID},
		}
		result, err := s.HandleThreadTool(ctx, request)
		discussion, ok := result.(threadDiscussion)
		if err != nil || !ok || len(discussion.Posts) != 1 || discussion.Posts[0].ID != target.Posts[0].ID || target.Thread.ID == run.ThreadID {
			t.Fatal(result, err, run.ThreadID)
		}
		request.Input.ThreadID = outside.Thread.ID
		_, err = s.HandleThreadTool(ctx, request)
		var denied *p.ThreadToolError
		if !errors.As(err, &denied) || denied.Code != "forbidden" {
			t.Fatal(err)
		}
	}
}
