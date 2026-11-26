package project

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
)

func (s *Service) CreateThread(ctx context.Context, input CreateThreadInput) (ThreadDetail, error) {
	var detail ThreadDetail
	user, err := requestUser(ctx)
	if err != nil {
		return detail, err
	}
	input.ClientID = strings.TrimSpace(input.ClientID)
	input.ProjectID = strings.TrimSpace(input.ProjectID)
	if input.ClientID == "" {
		return detail, problem("invalid_argument", "提交身份 clientId 不能为空")
	}
	if input.ProjectID == "" {
		return detail, problem("invalid_argument", "请选择 Thread 所属项目")
	}
	input.Title, err = validateThreadTitle(input.Title)
	if err != nil {
		return detail, err
	}
	input.Tags, err = normalizeThreadTags(input.Tags)
	if err != nil {
		return detail, err
	}
	creationInput, err := json.Marshal(input)
	if err != nil {
		return detail, err
	}
	err = s.change(ctx, func(tx *sql.Tx) error {
		project, err := ownedProject(ctx, tx, input.ProjectID, user.ID)
		if err != nil {
			return err
		}
		var priorID, priorInput string
		err = tx.QueryRowContext(ctx, "select id,creation_input from thread where owner_id=? and client_id=?", user.ID, input.ClientID).Scan(&priorID, &priorInput)
		if err == nil {
			if priorInput != string(creationInput) {
				return problem("conflict", "同一提交身份不能用于不同的 Thread 内容或提及对象")
			}
			detail, err = threadDetail(ctx, tx, priorID, user.ID)
			return err
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		thread := Thread{ID: id("thread"), ProjectID: project.ID, CreatorID: user.ID, Title: input.Title, Tags: input.Tags, CreatedAt: now()}
		if err := save(ctx, tx, "insert into thread(id,project_id,owner_id,client_id,creation_input,body) values(?,?,?,?,?,?)", thread, thread.ID, project.ID, user.ID, input.ClientID, string(creationInput)); err != nil {
			return err
		}
		// Thread creation and ordinary posting have independent operation identities.
		binding, err := selectMention(ctx, tx, thread.ID, user.ID, input.Mention, true)
		if err != nil {
			return err
		}
		_, err = publishPost(ctx, tx, thread.ID, Author{Kind: "user", ID: user.ID, Name: user.DisplayName}, user.ID, nil, input.Body, binding, "")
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
	if input.ReplyToPostID != "" && input.Mention != nil {
		return post, problem("invalid_argument", "回答问题时会自动提及提问的 Thread Agent")
	}
	err = s.change(ctx, func(tx *sql.Tx) error {
		if _, err := ownedThread(ctx, tx, threadID, user.ID); err != nil {
			return err
		}
		prior, err := many[Post](ctx, tx, "select body from post where thread_id=? and author_kind='user' and author_id=? and client_id=?", threadID, user.ID, input.ClientID)
		if err != nil {
			return err
		}
		if len(prior) != 0 {
			post = prior[0]
			if post.Body != input.Body || post.ReplyToPostID != input.ReplyToPostID ||
				(input.ReplyToPostID == "" && !sameMention(post.Mention, input.Mention)) {
				return problem("conflict", "同一提交身份不能用于不同的 Post 内容、提及对象或回复目标")
			}
			if _, err := selectMention(ctx, tx, threadID, user.ID, input.Mention, false); err != nil {
				return err
			}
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
		if input.ReplyToPostID != "" {
			var authorID string
			err := tx.QueryRowContext(ctx, `select post.author_id from pending_question
 join post on post.id=pending_question.post_id
 where pending_question.post_id=? and pending_question.thread_id=? and pending_question.user_id=?`,
				input.ReplyToPostID, threadID, user.ID).Scan(&authorID)
			if errors.Is(err, sql.ErrNoRows) {
				return problem("conflict", "待回答的问题不存在或已处理")
			}
			if err != nil {
				return err
			}
			kind := "thread_agent"
			if authorID == "router-"+user.ID {
				kind = "router_agent"
			}
			input.Mention = &MentionInput{Kind: kind, ID: authorID}
		}
		binding, err := selectMention(ctx, tx, threadID, user.ID, input.Mention, false)
		if err != nil {
			return err
		}
		post, err = publishPost(ctx, tx, threadID, Author{Kind: "user", ID: user.ID, Name: user.DisplayName}, user.ID, input.ClientID, input.Body, binding, input.ReplyToPostID)
		if err != nil || input.ReplyToPostID == "" {
			return err
		}
		_, err = tx.ExecContext(ctx, "delete from pending_question where post_id=?", input.ReplyToPostID)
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
	if firstPost && input.Kind != "registered_agent" && input.Kind != "router_agent" {
		return nil, problem("invalid_argument", "首条 Post 只能邀请注册 Agent 或提及 Christina")
	}
	binding, err := locateMention(ctx, tx, threadID, ownerID, *input)
	return &binding, err
}

func publishPost(ctx context.Context, tx *sql.Tx, threadID string, author Author, initiatorID string, clientID any, body string, binding *mentionBinding, replyToPostID string) (Post, error) {
	post := Post{ID: id("post"), ThreadID: threadID, Author: author, Body: body, CreatedAt: now(), ReplyToPostID: replyToPostID}
	var closed bool
	if err := tx.QueryRowContext(ctx, "select json_extract(body,'$.closedAt') is not null from thread where id=?", threadID).Scan(&closed); err != nil {
		return post, err
	}
	if closed {
		return post, problem("conflict", "Thread 已关闭，重开后才能发帖")
	}
	if err := validatePostBody(body); err != nil {
		return post, err
	}
	if binding != nil {
		post.Mention = &binding.Mention
	}
	if binding != nil && binding.Kind != "user" {
		work, err := bindPostWork(ctx, tx, post, initiatorID, *binding)
		if err != nil {
			return post, err
		}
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
	if post.Mention != nil && post.Mention.Kind == "user" {
		_, err := tx.ExecContext(ctx, "insert into pending_question(post_id,thread_id,user_id) values(?,?,?)", post.ID, threadID, post.Mention.ID)
		return post, err
	}
	if post.Work != nil {
		work := post.Work
		if err := save(ctx, tx, "insert into work(id,thread_id,post_id,thread_agent_id,session_id,node_id,sequence,state,body) values(?,?,?,nullif(?,''),?,?,?,?,?)", work, work.ID, threadID, post.ID, work.ThreadAgentID, work.SessionID, work.NodeID, work.Sequence, work.State); err != nil {
			return post, err
		}
		if work.RouterAgentID == "" {
			if err := ensureWorkspace(ctx, tx, threadID, work.NodeID); err != nil {
				return post, err
			}
		}
	}
	return post, nil
}

func bindPostWork(ctx context.Context, tx *sql.Tx, post Post, initiatorID string, binding mentionBinding) (Work, error) {
	work := Work{ID: id("work"), ThreadID: post.ThreadID, PostID: post.ID, InitiatorID: initiatorID, State: "queued", CreatedAt: now()}
	if binding.Kind == "router_agent" {
		thread, err := ownedThread(ctx, tx, post.ThreadID, initiatorID)
		if err != nil {
			return work, err
		}
		session, err := routerSession(ctx, tx, thread.ProjectID, binding.router.RegisteredAgentID)
		if err != nil {
			return work, err
		}
		work.RouterAgentID, work.ThreadAgentName = binding.router.ID, binding.router.Name
		work.SessionID, work.NodeID = session.ID, session.NodeID
		return work, nil
	}
	threadAgent, err := binding.threadAgentForWork(ctx, tx, post.ThreadID)
	if err != nil {
		return work, err
	}
	session, err := one[Session](ctx, tx, "select body from session where id=?", threadAgent.SessionID)
	if err != nil {
		return work, err
	}
	work.ThreadAgentID, work.ThreadAgentName = threadAgent.ID, threadAgent.Name
	work.SessionID, work.NodeID = session.ID, session.NodeID
	return work, nil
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

func ownedThread(ctx context.Context, q queryer, threadID, userID string) (Thread, error) {
	return one[Thread](ctx, q, "select body from thread where id=? and owner_id=?", threadID, userID)
}

func threadDetail(ctx context.Context, q queryer, threadID, userID string) (ThreadDetail, error) {
	var detail ThreadDetail
	thread, err := ownedThread(ctx, q, threadID, userID)
	if err != nil {
		return detail, err
	}
	project, err := loadProject(ctx, q, thread.ProjectID)
	if err != nil {
		return detail, err
	}
	posts, err := many[Post](ctx, q, `select
	case when pending_question.post_id is null then current_post.body else json_patch(current_post.body,'{"needsReply":true}') end
 from current_post left join pending_question on pending_question.post_id=current_post.id and pending_question.user_id=? and ?
 where current_post.thread_id=? order by current_post.sequence`, userID, thread.ClosedAt == "", threadID)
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
		byPost[work.PostID] = work
	}
	for index := range posts {
		if work, exists := byPost[posts[index].ID]; exists {
			posts[index].Work = &work
		}
	}
	threadAgents, err := many[ThreadAgent](ctx, q, "select body from thread_agent where thread_id=? order by rowid", threadID)
	if err != nil {
		return detail, err
	}
	workspaces, err := many[Workspace](ctx, q, `select json_patch(workspace.body,json_object('locationFailure',json_extract(location.body,'$.failure')))
 from workspace join project_directory_attempt location on location.command_id=workspace.location_command_id
 where workspace.thread_id=? order by workspace.rowid`, threadID)
	if err != nil {
		return detail, err
	}
	return ThreadDetail{Thread: thread, Project: project, Posts: posts, ThreadAgents: threadAgents, Workspaces: workspaces}, nil
}

func (s *Service) Threads(ctx context.Context) ([]ThreadSummary, error) {
	user, err := requestUser(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := s.db.QueryContext(ctx, `select thread.body,project.body,latest.body,question.body
 from thread join project on project.id=thread.project_id
 join current_post latest on latest.thread_id=thread.id
 left join current_post question on json_extract(thread.body,'$.closedAt') is null and question.publication_order=(
   select min(question_post.publication_order) from pending_question
   join post question_post on question_post.id=pending_question.post_id
   where pending_question.thread_id=thread.id and pending_question.user_id=thread.owner_id)
 where thread.owner_id=? and latest.sequence=(select max(sequence) from post where thread_id=thread.id)
 order by question.publication_order is null, question.publication_order, latest.publication_order desc`, user.ID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	threads := []ThreadSummary{}
	for rows.Next() {
		var thread Thread
		var project Project
		var post Post
		var threadBody, projectBody, postBody, questionBody []byte
		if err := rows.Scan(&threadBody, &projectBody, &postBody, &questionBody); err != nil {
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
		summary := ThreadSummary{Thread: thread, ProjectName: project.Name, LastPost: previewPost(post)}
		if len(questionBody) != 0 {
			var question Post
			if err := json.Unmarshal(questionBody, &question); err != nil {
				return nil, err
			}
			preview := previewPost(question)
			summary.PendingQuestion = &preview
		}
		threads = append(threads, summary)
	}
	return threads, rows.Err()
}

func previewPost(post Post) PostPreview {
	excerpt := []rune(strings.Join(strings.Fields(post.Body), " "))
	if len(excerpt) > 120 {
		excerpt = append(excerpt[:120], '…')
	}
	return PostPreview{ID: post.ID, Excerpt: string(excerpt), Author: post.Author, CreatedAt: post.CreatedAt}
}
