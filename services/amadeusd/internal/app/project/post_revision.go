package project

import (
	"context"
	"database/sql"
)

const selectPostRevisions = `select json_object('body',content,'author',json(editor),'createdAt',created_at)
 from post_revision where post_id=? order by revision_order`

func editPost(ctx context.Context, tx *sql.Tx, thread Thread, postID, body string, editor Author) (Post, error) {
	if err := validatePostBody(body); err != nil {
		return Post{}, err
	}
	post, err := one[Post](ctx, tx, "select body from current_post where thread_id=? and id=?", thread.ID, postID)
	if err != nil || post.Body == body {
		return post, err
	}
	post.Body, post.EditedAt, post.EditedBy = body, now(), &editor
	err = save(ctx, tx, "insert into post_revision(post_id,content,created_at,editor) values(?,?,?,?)", editor, post.ID, body, post.EditedAt)
	return post, err
}

func (s *Service) PostRevisions(ctx context.Context, threadID, postID string) ([]PostRevision, error) {
	user, err := requestUser(ctx)
	if err != nil {
		return nil, err
	}
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if _, err := ownedThread(ctx, tx, threadID, user.ID); err != nil {
		return nil, err
	}
	original, err := one[Post](ctx, tx, "select body from post where thread_id=? and id=?", threadID, postID)
	if err != nil {
		return nil, err
	}
	changes, err := many[PostRevision](ctx, tx, selectPostRevisions, postID)
	if err != nil {
		return nil, err
	}
	revisions := append([]PostRevision{{Body: original.Body, Author: original.Author, CreatedAt: original.CreatedAt}}, changes...)
	return revisions, tx.Commit()
}
