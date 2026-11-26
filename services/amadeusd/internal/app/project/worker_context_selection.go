package project

import (
	"context"
	"database/sql"
	"sort"
	"strings"
)

type workerContextSelection struct {
	Posts []workerContextPost `json:"posts,omitempty"`
	Note  string              `json:"note,omitempty"`
}

type workerContextPost struct {
	PostID   string `json:"postId"`
	Revision int64  `json:"revision"`
}

type workerContext struct {
	Posts      []Post              `json:"posts,omitempty"`
	References []workerContextPost `json:"references,omitempty"`
	Note       string              `json:"note,omitempty"`
}

func resolveWorkerContext(ctx context.Context, tx *sql.Tx, threadID, triggerPostID string, selection workerContextSelection) (workerContext, error) {
	frozen := workerContext{Note: strings.TrimSpace(selection.Note)}
	revisions := make(map[string]int64, len(selection.Posts))
	for _, ref := range selection.Posts {
		if ref.PostID == "" || ref.Revision < 1 {
			return workerContext{}, problem("invalid_argument", "背景需要 Post ID 和正整数版本号")
		}
		if ref.PostID == triggerPostID || revisions[ref.PostID] != 0 {
			return workerContext{}, problem("invalid_argument", "背景不能重复引用 Post 或引用触发 Post")
		}
		revisions[ref.PostID] = ref.Revision

		post, err := one[Post](ctx, tx, "select body from post where thread_id=? and id=?", threadID, ref.PostID)
		if err != nil {
			return workerContext{}, err
		}
		if ref.Revision > 1 {
			revision, err := one[PostRevision](ctx, tx, selectPostRevisions+" limit 1 offset ?", post.ID, ref.Revision-2)
			if err != nil {
				return workerContext{}, err
			}
			post.Body, post.EditedAt, post.EditedBy = revision.Body, revision.CreatedAt, &revision.Author
		}
		frozen.Posts = append(frozen.Posts, post)
	}
	sort.Slice(frozen.Posts, func(i, j int) bool { return frozen.Posts[i].Sequence < frozen.Posts[j].Sequence })
	for _, post := range frozen.Posts {
		frozen.References = append(frozen.References, workerContextPost{PostID: post.ID, Revision: revisions[post.ID]})
	}
	return frozen, nil
}
