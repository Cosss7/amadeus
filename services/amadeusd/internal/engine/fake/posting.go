package fake

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func (s *scriptedSession) post(ctx context.Context, environment map[string]string, activity, id, body string) (p.AgentPostResult, error) {
	var result p.AgentPostResult
	command := environment["AMADEUS_POST_COMMAND"]
	if command == "" {
		return result, fmt.Errorf("posting CLI is unavailable")
	}
	call := exec.CommandContext(ctx, command, "post", "--id", id, "--body", body)
	call.Env = os.Environ()
	for key, value := range environment {
		call.Env = append(call.Env, key+"="+value)
	}
	output, err := call.Output()
	if call.ProcessState != nil {
		s.Session.mu.Lock()
		if s.helperExits == nil {
			s.helperExits = map[string]bool{}
		}
		s.helperExits[activity] = true
		s.Session.mu.Unlock()
	}
	if json.Unmarshal(output, &result) != nil {
		return result, fmt.Errorf("posting CLI returned no decision: %w", err)
	}
	if result.PostID == "" && result.Failure == nil {
		return result, fmt.Errorf("posting CLI returned an empty decision")
	}
	return result, nil
}

func (s *scriptedSession) publishScenario(ctx context.Context, environment map[string]string, activity string) error {
	pause := func(duration time.Duration) error {
		if s.demoTiming {
			return ctx.Err()
		}
		timer := time.NewTimer(duration)
		defer timer.Stop()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-timer.C:
			return nil
		}
	}
	if s.model == "test/post-retry" {
		const body = "连接恢复后保留同一次主动发布。"
		for {
			result, err := s.post(ctx, environment, activity, "retry-op", body)
			if err != nil {
				return err
			}
			if result.PostID != "" {
				repeat, err := s.post(ctx, environment, activity, "retry-op", body)
				if err != nil || repeat.PostID != result.PostID {
					return fmt.Errorf("repeated posting operation changed its result")
				}
				return pause(300 * time.Millisecond)
			}
			if result.Failure.Code != "result_unknown" {
				return fmt.Errorf("posting operation rejected: %s", result.Failure.Message)
			}
			if err := pause(200 * time.Millisecond); err != nil {
				return err
			}
		}
	}
	target := strings.TrimPrefix(s.model, "test/post-collaboration/")
	steps := []struct {
		id, body string
		rejected bool
	}{
		{"progress-1", "本轮进展一：已读取 Thread 背景。", false},
		{"progress-2", "本轮进展二：正在继续处理。", false},
		{"bad-unknown", "@amadeus-missing-target 请继续处理。", true},
		{"bad-many", "@amadeus-missing-target @amadeus-missing-target 请继续处理。", true},
		{"corrected", "主动发布校验错误已在本轮修正。", false},
		{"handoff", "@" + target + " 请检查当前 Thread 的工作。", false},
		{"question", "请确认下一步的处理方向；回复时请提及我的临时名字。", false},
	}
	for _, step := range steps {
		result, err := s.post(ctx, environment, activity, step.id, step.body)
		if err != nil {
			return err
		}
		if step.rejected {
			if result.Failure == nil || result.Failure.Code != "invalid_argument" {
				return fmt.Errorf("invalid post was not rejected by the publication rules")
			}
		} else if result.PostID == "" {
			return fmt.Errorf("valid post was not published: %+v", result.Failure)
		}
		if step.id == "progress-2" {
			if err := pause(2500 * time.Millisecond); err != nil {
				return err
			}
		}
		if step.id == "handoff" {
			repeat, err := s.post(ctx, environment, activity, step.id, step.body)
			if err != nil || repeat.PostID != result.PostID {
				return fmt.Errorf("handoff retry changed the published post")
			}
		}
	}
	return pause(300 * time.Millisecond)
}
