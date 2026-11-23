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
	user, err := requestUser(ctx)
	if err != nil {
		return detail, err
	}
	input.ClientID = strings.TrimSpace(input.ClientID)
	input.Title = strings.TrimSpace(input.Title)
	input.ProjectID = strings.TrimSpace(input.ProjectID)
	if input.ClientID == "" {
		return detail, problem("invalid_argument", "提交身份 clientId 不能为空")
	}
	if input.Title == "" || !utf8.ValidString(input.Title) || input.ProjectID == "" {
		return detail, problem("invalid_argument", "标题和所属项目不能为空")
	}
	err = s.change(ctx, func(tx *sql.Tx) error {
		project, err := memberProject(ctx, tx, input.ProjectID, user.ID)
		if err != nil {
			return err
		}
		prior, err := many[Thread](ctx, tx, "select body from thread where owner_id=? and client_id=?", user.ID, input.ClientID)
		if err != nil {
			return err
		}
		if len(prior) != 0 {
			detail, err = threadDetail(ctx, tx, prior[0].ID, user.ID)
			if err != nil {
				return err
			}
			if detail.Thread.Title != input.Title || detail.Thread.ProjectID != input.ProjectID || len(detail.Posts) == 0 || detail.Posts[0].Body != input.Body || !sameMention(detail.Posts[0].Mention, input.Mention) {
				return problem("conflict", "同一提交身份不能用于不同的 Thread 内容或提及对象")
			}
			_, err = selectMention(ctx, tx, detail.Thread.ID, user.ID, input.Mention, true)
			return err
		}
		thread := Thread{ID: id("thread"), ProjectID: project.ID, CreatorID: user.ID, Title: input.Title, CreatedAt: now()}
		if err := save(ctx, tx, "insert into thread(id,project_id,owner_id,client_id,body) values(?,?,?,?,?)", thread, thread.ID, project.ID, user.ID, input.ClientID); err != nil {
			return err
		}
		// Thread creation and ordinary posting have independent operation identities.
		binding, err := selectMention(ctx, tx, thread.ID, user.ID, input.Mention, true)
		if err != nil {
			return err
		}
		_, err = publishPost(ctx, tx, thread.ID, Author{Kind: "user", ID: user.ID, Name: user.DisplayName}, user.ID, nil, input.Body, binding)
		if err != nil {
			return err
		}
		detail, err = threadDetail(ctx, tx, thread.ID, user.ID)
		return err
	})
	return detail, err
}

func (s *Service) CreatePost(ctx context.Context, threadID string, input CreatePostInput) (Post, error) {
	var post Post
	user, err := requestUser(ctx)
	if err != nil {
		return post, err
	}
	input.ClientID = strings.TrimSpace(input.ClientID)
	if input.ClientID == "" {
		return post, problem("invalid_argument", "提交身份 clientId 不能为空")
	}
	err = s.change(ctx, func(tx *sql.Tx) error {
		thread, err := memberThread(ctx, tx, threadID, user.ID)
		if err != nil {
			return err
		}
		if input.Mention != nil && thread.CreatorID != user.ID {
			return problem("forbidden", "只有 Thread 创建者可以调用 Agent")
		}
		prior, err := many[Post](ctx, tx, "select body from post where thread_id=? and author_kind='user' and author_id=? and client_id=?", threadID, user.ID, input.ClientID)
		if err != nil {
			return err
		}
		if len(prior) != 0 && (prior[0].Body != input.Body || !sameMention(prior[0].Mention, input.Mention)) {
			return problem("conflict", "同一提交身份不能用于不同的 Post 内容或提及对象")
		}
		binding, err := selectMention(ctx, tx, threadID, user.ID, input.Mention, false)
		if err != nil {
			return err
		}
		if len(prior) != 0 {
			post = prior[0]
			works, err := many[Work](ctx, tx, "select body from work where post_id=?", post.ID)
			if err != nil {
				return err
			}
			if len(works) > 0 {
				post.Work = &works[0]
				return setCanStop(ctx, tx, post.Work)
			}
			return nil
		}
		post, err = publishPost(ctx, tx, threadID, Author{Kind: "user", ID: user.ID, Name: user.DisplayName}, user.ID, input.ClientID, input.Body, binding)
		return err
	})
	return post, err
}

func sameMention(stored *Mention, input *MentionInput) bool {
	if stored == nil || input == nil {
		return stored == nil && input == nil
	}
	return stored.ID == input.ID && stored.Kind == input.Kind
}

func selectMention(ctx context.Context, tx *sql.Tx, threadID, ownerID string, input *MentionInput, firstPost bool) (*mentionBinding, error) {
	if input == nil {
		return nil, nil
	}
	if firstPost && input.Kind != "registered_agent" {
		return nil, problem("invalid_argument", "首条 Post 只能邀请注册 Agent")
	}
	binding, err := locateMention(ctx, tx, threadID, ownerID, *input)
	return &binding, err
}

func publishPost(ctx context.Context, tx *sql.Tx, threadID string, author Author, initiatorID string, clientID any, body string, binding *mentionBinding) (Post, error) {
	post := Post{ID: id("post"), ThreadID: threadID, Author: author, Body: body, CreatedAt: now()}
	if err := validatePostBody(body); err != nil {
		return post, err
	}
	if binding != nil {
		participant, err := binding.participantForWork(ctx, tx, threadID)
		if err != nil {
			return post, err
		}
		post.Mention = &binding.Mention
		session, err := one[Session](ctx, tx, "select body from session where id=?", participant.SessionID)
		if err != nil {
			return post, err
		}
		work := Work{ID: id("work"), ThreadID: threadID, PostID: post.ID, InitiatorID: initiatorID, ParticipantID: participant.ID, ParticipantName: participant.Name, SessionID: participant.SessionID, NodeID: session.NodeID, State: "queued", CreatedAt: now()}
		if err := tx.QueryRowContext(ctx, "select coalesce(max(sequence),0)+1 from work where thread_id=?", threadID).Scan(&work.Sequence); err != nil {
			return post, err
		}
		post.Work = &work
	}
	if err := tx.QueryRowContext(ctx, "select coalesce(max(sequence),0)+1 from post where thread_id=?", threadID).Scan(&post.Sequence); err != nil {
		return post, err
	}
	stored := post
	stored.Work = nil
	if err := save(ctx, tx, "insert into post(id,thread_id,sequence,author_kind,author_id,client_id,body) values(?,?,?,?,?,?,?)", stored, post.ID, threadID, post.Sequence, author.Kind, author.ID, clientID); err != nil {
		return post, err
	}
	if post.Work != nil {
		work := post.Work
		if err := save(ctx, tx, "insert into work(id,thread_id,post_id,participant_id,session_id,node_id,sequence,state,body) values(?,?,?,?,?,?,?,?,?)", work, work.ID, threadID, post.ID, work.ParticipantID, work.SessionID, work.NodeID, work.Sequence, work.State); err != nil {
			return post, err
		}
		if err := ensureWorkspace(ctx, tx, threadID, work.NodeID); err != nil {
			return post, err
		}
	}
	return post, nil
}

func (s *Service) Thread(ctx context.Context, threadID string) (ThreadDetail, error) {
	var detail ThreadDetail
	user, err := requestUser(ctx)
	if err != nil {
		return detail, err
	}
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return detail, err
	}
	defer tx.Rollback()
	detail, err = threadDetail(ctx, tx, threadID, user.ID)
	if err != nil {
		return detail, err
	}
	return detail, tx.Commit()
}

func memberThread(ctx context.Context, q queryer, threadID, userID string) (Thread, error) {
	return one[Thread](ctx, q, `select thread.body from thread join project_member
 on project_member.project_id=thread.project_id where thread.id=? and project_member.user_id=?`, threadID, userID)
}

func threadDetail(ctx context.Context, q queryer, threadID, userID string) (ThreadDetail, error) {
	var detail ThreadDetail
	thread, err := memberThread(ctx, q, threadID, userID)
	if err != nil {
		return detail, err
	}
	project, err := loadProject(ctx, q, thread.ProjectID)
	if err != nil {
		return detail, err
	}
	posts, err := many[Post](ctx, q, "select body from post where thread_id=? order by sequence", threadID)
	if err != nil {
		return detail, err
	}
	works, err := many[Work](ctx, q, "select body from work where thread_id=? order by sequence", threadID)
	if err != nil {
		return detail, err
	}
	byPost := map[string]Work{}
	for _, work := range works {
		if err := setCanStop(ctx, q, &work); err != nil {
			return detail, err
		}
		if userID != work.InitiatorID {
			work.Failure = nil
			work.NodeID = ""
		}
		byPost[work.PostID] = work
	}
	for index := range posts {
		if work, exists := byPost[posts[index].ID]; exists {
			posts[index].Work = &work
		}
	}
	participants, err := many[Participant](ctx, q, "select body from participant where thread_id=? order by rowid", threadID)
	if err != nil {
		return detail, err
	}
	detail = ThreadDetail{Thread: thread, Project: project, Posts: posts, Participants: participants, Workspaces: []Workspace{}}
	if thread.CreatorID == userID {
		workspaces, err := many[Workspace](ctx, q, `select json_patch(workspace.body,json_object('locationFailure',json_extract(location.body,'$.failure')))
 from workspace join project_directory_attempt location on location.command_id=workspace.location_command_id
 where workspace.thread_id=? order by workspace.rowid`, threadID)
		if err != nil {
			return ThreadDetail{}, err
		}
		detail.Workspaces = workspaces
	}
	return detail, nil
}

func (s *Service) Threads(ctx context.Context) ([]ThreadSummary, error) {
	user, err := requestUser(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := s.db.QueryContext(ctx, `select thread.body,project.body,latest.body
 from thread join project on project.id=thread.project_id
 join project_member on project_member.project_id=thread.project_id
 join post latest on latest.thread_id=thread.id
 where project_member.user_id=? and latest.sequence=(select max(sequence) from post where thread_id=thread.id)
 order by latest.publication_order desc`, user.ID)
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
