package project

import (
	"database/sql"
	"slices"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func TestWorkerContextFreezesSelectedVersionsInPublicationOrder(t *testing.T) {
	s := testStore(t, ":memory:")
	ctx := t.Context()
	project, router, discussion := activeRouter(t, s)
	threadID := discussion.Thread.ID
	original := discussion.Posts[0]
	unedited, err := s.CreatePost(ctx, threadID, CreatePostInput{ClientID: "second", Body: "另一条讨论"})
	if err != nil {
		t.Fatal(err)
	}
	trigger, err := s.CreatePost(ctx, threadID, CreatePostInput{ClientID: "trigger", Body: "当前交办"})
	if err != nil {
		t.Fatal(err)
	}
	outside, err := s.CreateThread(ctx, CreateThreadInput{ClientID: "outside", ProjectID: project.ID, Title: "Other", Body: "其他 Thread"})
	if err != nil {
		t.Fatal(err)
	}
	edit := func(operation, body string) {
		t.Helper()
		toolValue[Post](t, s, routerToolRequest(router, &p.EditPost{PostID: original.ID, Body: body}, operation, threadID))
	}
	edit("edit-1", "选中的正文")
	read := func() threadDiscussion {
		return toolValue[threadDiscussion](t, s, routerToolRequest(router, &p.ReadThread{}, "", threadID))
	}
	first := read()
	if len(first.Posts) != 3 || first.Posts[0].Revision != 2 || first.Posts[0].Body != "选中的正文" || first.Posts[1].Revision != 1 {
		t.Fatal(first.Posts)
	}
	edit("edit-2", "最新正文")
	frozen, err := func() (workerContext, error) {
		tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
		if err != nil {
			return workerContext{}, err
		}
		defer tx.Rollback()
		return resolveWorkerContext(ctx, tx, threadID, trigger.ID, workerContextSelection{
			Posts: []workerContextPost{{PostID: unedited.ID, Revision: 1}, {PostID: original.ID, Revision: first.Posts[0].Revision}},
			Note:  "按这两条讨论执行",
		})
	}()
	if err != nil || len(frozen.Posts) != 2 || frozen.Posts[0].ID != original.ID || frozen.Posts[0].Body != "选中的正文" ||
		frozen.Posts[0].Author != original.Author || frozen.Posts[1].ID != unedited.ID || frozen.Note != "按这两条讨论执行" {
		t.Fatal(frozen, err)
	}
	wantReferences := []workerContextPost{{PostID: original.ID, Revision: 2}, {PostID: unedited.ID, Revision: 1}}
	if !slices.Equal(frozen.References, wantReferences) {
		t.Fatalf("references = %+v, want %+v", frozen.References, wantReferences)
	}
	if current := read().Posts[0]; current.Revision != 3 || current.Body != "最新正文" {
		t.Fatal(current)
	}

	for _, invalid := range []struct {
		name string
		refs []workerContextPost
		code string
	}{
		{"outside Thread", []workerContextPost{{PostID: outside.Posts[0].ID, Revision: 1}}, "not_found"},
		{"unknown revision", []workerContextPost{{PostID: original.ID, Revision: 4}}, "not_found"},
		{"missing revision", []workerContextPost{{PostID: original.ID}}, "invalid_argument"},
		{"duplicate Post", []workerContextPost{{PostID: original.ID, Revision: 1}, {PostID: original.ID, Revision: 2}}, "invalid_argument"},
		{"trigger Post", []workerContextPost{{PostID: trigger.ID, Revision: 1}}, "invalid_argument"},
	} {
		t.Run(invalid.name, func(t *testing.T) {
			tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback()
			_, err = resolveWorkerContext(ctx, tx, threadID, trigger.ID, workerContextSelection{Posts: invalid.refs})
			requireCode(t, err, invalid.code)
		})
	}
}
