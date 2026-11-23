package project

import "testing"

func TestRemovingProjectMemberSettlesWorkAndBlocksLatePublications(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	thread := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	if _, err := s.CreatePost(ctx, thread.Thread.ID, CreatePostInput{ClientID: "queued", Mention: registeredMention(t, s, "helper"), Body: "后续工作"}); err != nil {
		t.Fatal(err)
	}
	otherThread, err := s.CreateThread(ctx, CreateThreadInput{ClientID: "pending", ProjectID: project.ID, Title: "待准备", Mention: registeredMention(t, s, "helper"), Body: "等待准备"})
	if err != nil {
		t.Fatal(err)
	}
	oldPrepare := pendingTestWorkspace(t, s, otherThread)

	if _, err := s.AdminRemoveProjectMember(ctx, project.ID, testUser.ID); err != nil {
		t.Fatal(err)
	}
	_, err = s.Thread(ctx, thread.Thread.ID)
	requireCode(t, err, "not_found")
	if pending, err := s.PendingWorkspaceRequests(ctx, registration); err != nil || len(pending) != 0 {
		t.Fatal("revoked member has pending preparation", pending, err)
	}
	if marked, err := s.MarkWorkspaceDispatched(ctx, oldPrepare); err != nil || marked {
		t.Fatal("preselected preparation was dispatched after revocation", marked, err)
	}
	stops, err := s.PendingStops(ctx, registration.NodeID)
	if err != nil || len(stops) != 1 || stops[0].RunID != run.ID {
		t.Fatal("running work should have a durable stop request", stops, err)
	}
	if _, err := s.AdminAddProjectMember(ctx, project.ID, testUser.ID); err != nil {
		t.Fatal(err)
	}
	view, err := s.Thread(ctx, thread.Thread.ID)
	if err != nil || view.Posts[0].Work.State != "stopping" || view.Posts[1].Work.State != "cancelled" {
		t.Fatal(view, err)
	}
	if result := receivePost(t, s, "late-tool", activePost(run, "late", "@helper 迟到的输出")); result.Failure == nil || result.Failure.Code != "forbidden" {
		t.Fatal(result)
	}
	accept(t, s, "late-final", final(run, "迟到的最终回复"))
	sendStop(t, s, stops[0])
	accept(t, s, "stop-proof", stopReceipt(stops[0], provenStop()))
	view, err = s.Thread(ctx, thread.Thread.ID)
	if err != nil || len(view.Posts) != 2 || view.Posts[0].Work.State != "cancelled" || view.Posts[1].Work.State != "cancelled" {
		t.Fatal(view, err)
	}
	if next, err := s.ClaimNextRun(ctx, registration); err != nil || next != nil {
		t.Fatal("readmission resurrected a cancelled Work", next, err)
	}
}
