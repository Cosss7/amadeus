package project

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"
	"unicode/utf8"
)

func (s *Service) CreateThread(ctx context.Context, input CreateThreadInput) (ThreadDetail, error) {
	var detail ThreadDetail
	input.ClientID = strings.TrimSpace(input.ClientID)
	input.Title = strings.TrimSpace(input.Title)
	input.ProjectID = strings.TrimSpace(input.ProjectID)
	if input.ClientID == "" {
		return detail, problem("invalid_argument", "提交身份 clientId 不能为空")
	}
	err := s.change(ctx, func(tx *sql.Tx) error {
		prior, err := many[Thread](ctx, tx, "select body from thread where owner_id=? and client_id=?", LocalUser, input.ClientID)
		if err != nil {
			return err
		}
		if len(prior) != 0 {
			detail, err = threadDetail(ctx, tx, prior[0].ID)
			if err != nil {
				return err
			}
			if detail.Thread.Title != input.Title || detail.Thread.ProjectID != input.ProjectID || len(detail.Posts) == 0 || detail.Posts[0].Body != input.Body {
				return problem("conflict", "同一提交身份不能用于不同的 Thread 内容")
			}
			return nil
		}
		if input.Title == "" || !utf8.ValidString(input.Title) || input.ProjectID == "" {
			return problem("invalid_argument", "标题和所属项目不能为空")
		}
		if err := validatePostBody(input.Body); err != nil {
			return err
		}
		project, err := one[Project](ctx, tx, "select body from project where id=?", input.ProjectID)
		if err != nil {
			return err
		}
		thread := Thread{ID: id("thread"), ProjectID: project.ID, Title: input.Title, CreatedAt: now()}
		if err := save(ctx, tx, "insert into thread(id,project_id,owner_id,client_id,body) values(?,?,?,?,?)", thread, thread.ID, project.ID, LocalUser, input.ClientID); err != nil {
			return err
		}
		// Thread creation and ordinary posting have independent operation identities.
		post, err := insertPost(ctx, tx, thread.ID, nil, input.Body)
		if err != nil {
			return err
		}
		detail = ThreadDetail{Thread: thread, Project: project, Posts: []Post{post}}
		return nil
	})
	return detail, err
}

func (s *Service) CreatePost(ctx context.Context, threadID string, input CreatePostInput) (Post, error) {
	var post Post
	input.ClientID = strings.TrimSpace(input.ClientID)
	if input.ClientID == "" {
		return post, problem("invalid_argument", "提交身份 clientId 不能为空")
	}
	err := s.change(ctx, func(tx *sql.Tx) error {
		if _, err := one[Thread](ctx, tx, "select body from thread where id=? and owner_id=?", threadID, LocalUser); err != nil {
			return err
		}
		prior, err := many[Post](ctx, tx, "select body from post where thread_id=? and author_id=? and client_id=?", threadID, LocalUser, input.ClientID)
		if err != nil {
			return err
		}
		if len(prior) != 0 {
			post = prior[0]
			if post.Body != input.Body {
				return problem("conflict", "同一提交身份不能用于不同的 Post 内容")
			}
			return nil
		}
		if err := validatePostBody(input.Body); err != nil {
			return err
		}
		post, err = insertPost(ctx, tx, threadID, input.ClientID, input.Body)
		return err
	})
	return post, err
}

func insertPost(ctx context.Context, tx *sql.Tx, threadID string, clientID any, body string) (Post, error) {
	post := Post{ID: id("post"), ThreadID: threadID, Author: Author{Kind: "user", ID: LocalUser, Name: "你"}, Body: body, CreatedAt: now()}
	if err := tx.QueryRowContext(ctx, "select coalesce(max(sequence),0)+1 from post where thread_id=?", threadID).Scan(&post.Sequence); err != nil {
		return post, err
	}
	err := save(ctx, tx, "insert into post(id,thread_id,sequence,author_id,client_id,body) values(?,?,?,?,?,?)", post, post.ID, threadID, post.Sequence, LocalUser, clientID)
	return post, err
}

func (s *Service) Thread(ctx context.Context, threadID string) (ThreadDetail, error) {
	var detail ThreadDetail
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return detail, err
	}
	defer tx.Rollback()
	detail, err = threadDetail(ctx, tx, threadID)
	if err != nil {
		return detail, err
	}
	return detail, tx.Commit()
}

func threadDetail(ctx context.Context, q queryer, threadID string) (ThreadDetail, error) {
	var detail ThreadDetail
	thread, err := one[Thread](ctx, q, "select body from thread where id=? and owner_id=?", threadID, LocalUser)
	if err != nil {
		return detail, err
	}
	project, err := one[Project](ctx, q, "select body from project where id=?", thread.ProjectID)
	if err != nil {
		return detail, err
	}
	posts, err := many[Post](ctx, q, "select body from post where thread_id=? order by sequence", threadID)
	return ThreadDetail{Thread: thread, Project: project, Posts: posts}, err
}

func (s *Service) Threads(ctx context.Context) ([]ThreadSummary, error) {
	rows, err := s.db.QueryContext(ctx, `select thread.body,project.body,latest.body
 from thread join project on project.id=thread.project_id
 join post latest on latest.thread_id=thread.id
 where thread.owner_id=? and latest.sequence=(select max(sequence) from post where thread_id=thread.id)
 order by latest.publication_order desc`, LocalUser)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	threads := []ThreadSummary{}
	for rows.Next() {
		var thread Thread
		var project Project
		var post Post
		var threadBody, projectBody, postBody []byte
		if err := rows.Scan(&threadBody, &projectBody, &postBody); err != nil {
			return nil, err
		}
		for _, field := range []struct {
			body  []byte
			value any
		}{{threadBody, &thread}, {projectBody, &project}, {postBody, &post}} {
			if err := json.Unmarshal(field.body, field.value); err != nil {
				return nil, err
			}
		}
		excerpt := []rune(strings.Join(strings.Fields(post.Body), " "))
		if len(excerpt) > 120 {
			excerpt = append(excerpt[:120], '…')
		}
		threads = append(threads, ThreadSummary{Thread: thread, ProjectName: project.Name, LastPost: PostPreview{ID: post.ID, Excerpt: string(excerpt), Author: post.Author, CreatedAt: post.CreatedAt}})
	}
	return threads, rows.Err()
}
