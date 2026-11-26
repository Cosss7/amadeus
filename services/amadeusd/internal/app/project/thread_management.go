package project

import (
	"context"
	"database/sql"
	"strings"
	"unicode"
	"unicode/utf8"
)

func (s *Service) UpdateThread(ctx context.Context, threadID string, input ThreadUpdate) (Thread, error) {
	return s.changeOwnedThread(ctx, threadID, func(tx *sql.Tx, thread Thread) (Thread, error) {
		return updateThread(ctx, tx, thread, input)
	})
}

func (s *Service) CloseThread(ctx context.Context, threadID string) (Thread, error) {
	return s.changeOwnedThread(ctx, threadID, func(tx *sql.Tx, thread Thread) (Thread, error) {
		return closeThread(ctx, tx, thread, "")
	})
}

func (s *Service) ReopenThread(ctx context.Context, threadID string) (Thread, error) {
	return s.changeOwnedThread(ctx, threadID, func(tx *sql.Tx, thread Thread) (Thread, error) {
		return reopenThread(ctx, tx, thread)
	})
}

func (s *Service) changeOwnedThread(ctx context.Context, threadID string, change func(*sql.Tx, Thread) (Thread, error)) (Thread, error) {
	user, err := requestUser(ctx)
	if err != nil {
		return Thread{}, err
	}
	var result Thread
	err = s.change(ctx, func(tx *sql.Tx) error {
		thread, err := ownedThread(ctx, tx, threadID, user.ID)
		if err != nil {
			return err
		}
		result, err = change(tx, thread)
		return err
	})
	return result, err
}

func validateThreadTitle(title string) (string, error) {
	title = strings.TrimSpace(title)
	if title == "" || !utf8.ValidString(title) {
		return "", problem("invalid_argument", "Thread 标题不能为空")
	}
	return title, nil
}

func normalizeThreadTags(tags []string) ([]string, error) {
	var result []string
	seen := map[string]bool{}
	for _, tag := range tags {
		tag = strings.TrimSpace(tag)
		if tag == "" || !utf8.ValidString(tag) || strings.ContainsFunc(tag, unicode.IsControl) {
			return nil, problem("invalid_argument", "Thread 标签必须是非空的单行文字")
		}
		if !seen[tag] {
			seen[tag] = true
			result = append(result, tag)
		}
	}
	return result, nil
}

func updateThread(ctx context.Context, tx *sql.Tx, thread Thread, input ThreadUpdate) (Thread, error) {
	if input.Title == nil && input.Tags == nil {
		return thread, problem("invalid_argument", "请指定要修改的 Thread 标题或标签")
	}
	if input.Title != nil {
		title, err := validateThreadTitle(*input.Title)
		if err != nil {
			return thread, err
		}
		thread.Title = title
	}
	if input.Tags != nil {
		tags, err := normalizeThreadTags(*input.Tags)
		if err != nil {
			return thread, err
		}
		thread.Tags = tags
	}
	return thread, saveThread(ctx, tx, thread)
}

func closeThread(ctx context.Context, tx *sql.Tx, thread Thread, exceptWorkID string) (Thread, error) {
	if thread.ClosedAt != "" {
		return thread, nil
	}
	var busy bool
	err := tx.QueryRowContext(ctx, `select exists(select 1 from work
 where work.thread_id=? and work.id<>? and (
   work.state in ('queued','dispatching','running','unknown','awaiting_post','correcting','stopping')
   or exists(select 1 from execution_run where execution_run.work_id=work.id and (capacity_held=1 or thread_held=1))))`, thread.ID, exceptWorkID).Scan(&busy)
	if err != nil {
		return thread, err
	}
	if busy {
		return thread, problem("conflict", "Thread 还有排队或尚未结算的工作")
	}
	thread.ClosedAt = now()
	return thread, saveThread(ctx, tx, thread)
}

func reopenThread(ctx context.Context, tx *sql.Tx, thread Thread) (Thread, error) {
	if thread.ClosedAt == "" {
		return thread, nil
	}
	thread.ClosedAt = ""
	return thread, saveThread(ctx, tx, thread)
}

func saveThread(ctx context.Context, tx *sql.Tx, thread Thread) error {
	return save(ctx, tx, "update thread set body=?2 where id=?1", thread, thread.ID)
}
