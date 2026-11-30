package project

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strconv"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

type threadDiscussion struct {
	Thread            Thread           `json:"thread"`
	Posts             []discussionPost `json:"posts"`
	ThreadAgents      []ThreadAgent    `json:"threadAgents"`
	NextAfterSequence int64            `json:"nextAfterSequence,omitempty"`
}

type discussionPost struct {
	Post
	Revision int64 `json:"revision"`
}

func (s *Service) HandleThreadTool(ctx context.Context, request p.ThreadToolRequest) (any, error) {
	action := request.Input.Action()
	reading, listing := action == "read_thread", action == "list_threads"
	if !reading && !listing {
		return s.handleThreadToolWrite(ctx, request)
	}
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	run, _, err := toolRun(ctx, tx, request)
	if err != nil {
		return nil, threadToolError(err)
	}
	if reading && request.Input.ThreadID == "" {
		return nil, &p.ThreadToolError{Code: "invalid_argument", Message: "读取 Thread 需要指定 threadId"}
	}
	if invalid, ok := request.Input.Operation.(*p.InvalidThreadToolOperation); ok {
		return nil, invalid.Failure
	}
	if listing {
		threads, err := many[Thread](ctx, tx, "select body from thread where project_id=? order by rowid", run.Dispatch.Execution.ProjectID)
		if err != nil {
			return nil, err
		}
		var registered []Mention
		if run.Dispatch.Config.Role == "router" {
			configured, err := agents(ctx, tx)
			if err != nil {
				return nil, err
			}
			for _, agent := range configured {
				registered = append(registered, Mention{Kind: "registered_agent", ID: agent.ID, Name: agent.Name})
			}
		}
		return struct {
			Threads          []Thread  `json:"threads"`
			RegisteredAgents []Mention `json:"registeredAgents,omitempty"`
		}{threads, registered}, tx.Commit()
	}
	read := request.Input.Operation.(*p.ReadThread)
	if read.AfterSequence < 0 {
		return nil, &p.ThreadToolError{Code: "invalid_argument", Message: "afterSequence 必须为非负整数"}
	}
	thread, err := loadThread(ctx, tx, request.Input.ThreadID)
	if err != nil {
		return nil, threadToolError(err)
	}
	if thread.ProjectID != run.Dispatch.Execution.ProjectID {
		return nil, &p.ThreadToolError{Code: "forbidden", Message: "只能读取本项目的 Thread"}
	}
	posts, next, err := discussionPage(ctx, tx, thread.ID, read.AfterSequence)
	if err != nil {
		return nil, err
	}
	agents, err := many[ThreadAgent](ctx, tx, "select body from thread_agent where thread_id=? order by rowid", thread.ID)
	if err != nil {
		return nil, err
	}
	return threadDiscussion{Thread: thread, Posts: posts, ThreadAgents: agents, NextAfterSequence: next}, tx.Commit()
}

func discussionPage(ctx context.Context, tx *sql.Tx, threadID string, after int64) ([]discussionPost, int64, error) {
	const postLimit = 25
	const byteLimit = 1 << 20
	rows, err := tx.QueryContext(ctx, `select body, 1+(select count(*) from post_revision where post_id=current_post.id)
 from current_post where thread_id=? and sequence>? order by sequence limit ?`, threadID, after, postLimit+1)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	posts := make([]discussionPost, 0, postLimit)
	size := 0
	for rows.Next() {
		var data []byte
		var post discussionPost
		if err := rows.Scan(&data, &post.Revision); err != nil {
			return nil, 0, err
		}
		postSize := len(data) + len(`,"revision":`) + len(strconv.FormatInt(post.Revision, 10))
		if len(posts) > 0 && (len(posts) == postLimit || size+postSize > byteLimit) {
			return posts, posts[len(posts)-1].Sequence, nil
		}
		if err := json.Unmarshal(data, &post.Post); err != nil {
			return nil, 0, err
		}
		posts = append(posts, post)
		size += postSize
	}
	return posts, 0, rows.Err()
}

func toolRun(ctx context.Context, tx *sql.Tx, request p.ThreadToolRequest) (Run, Work, error) {
	run, err := one[Run](ctx, tx, "select body from execution_run where id=?", request.Execution.RunID)
	if err != nil {
		return run, Work{}, err
	}
	if !run.Sent || run.Rejected || run.Result != nil || run.Dispatch.Execution != request.Execution || run.Dispatch.CommandID != request.CommandID ||
		request.InstanceID == "" || (run.InstanceID != "" && run.InstanceID != request.InstanceID) {
		return run, Work{}, problem("forbidden", "工具请求与当前工作不匹配")
	}
	work, err := one[Work](ctx, tx, "select body from work where id=?", run.WorkID)
	if err == nil && work.StopID != "" {
		err = problem("forbidden", "当前工作已经收到停止请求")
	}
	return run, work, err
}

func threadToolError(err error) error {
	var business *Error
	if errors.As(err, &business) {
		return &p.ThreadToolError{Code: business.Code, Message: business.Message}
	}
	return err
}
