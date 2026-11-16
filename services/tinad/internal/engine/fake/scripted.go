package fake

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"time"

	p "github.com/Cosss7/tina/packages/protocol"
	"github.com/Cosss7/tina/services/tinad/internal/engine"
)

// Scripted is a deterministic offline engine. Its model outputs are fixtures;
// production runtime code never interprets its output.
type Scripted struct{ *Driver }

func NewScripted() *Scripted { return &Scripted{New()} }
func (d *Scripted) Create(ctx context.Context, o engine.OpenOptions) (engine.Session, error) {
	s, err := d.Driver.Create(ctx, o)
	if err != nil {
		return nil, err
	}
	return &scriptedSession{Session: s.(*Session), options: o.Config.Options, model: o.Config.Model, scheduled: map[string]bool{}}, nil
}
func (d *Scripted) Resume(ctx context.Context, h p.SessionHandle, o engine.OpenOptions) (engine.Session, error) {
	s, err := d.Driver.Resume(ctx, h, o)
	if err != nil {
		return nil, err
	}
	return &scriptedSession{Session: s.(*Session), options: o.Config.Options, model: o.Config.Model, scheduled: map[string]bool{}}, nil
}

type scriptedSession struct {
	*Session
	options   map[string]json.RawMessage
	model     string
	mu        sync.Mutex
	scheduled map[string]bool
}

func (s *scriptedSession) Submit(ctx context.Context, in p.Input) (p.Receipt, error) {
	r, err := s.Session.Submit(ctx, in)
	if err != nil || r.Admission != p.Accepted {
		return r, err
	}
	s.mu.Lock()
	if s.scheduled[in.CommandID] {
		s.mu.Unlock()
		return r, nil
	}
	s.scheduled[in.CommandID] = true
	s.mu.Unlock()
	round := s.driver.inputCount(s.info.Handle.NativeID)
	delay := 100
	json.Unmarshal(s.options["delayMs"], &delay)
	if s.model == "test/slow" || s.model == "test/fail-once" || s.model == "test/correct-twice" {
		delay = 1000
	}
	if s.model == "test/wait" {
		return r, nil
	}
	if delay < 0 {
		return r, nil
	} // A controlled running activity for cancellation tests.
	if delay > 60000 {
		delay = 60000
	}
	go func() {
		timer := time.NewTimer(time.Duration(delay) * time.Millisecond)
		defer timer.Stop()
		select {
		case <-s.done:
			return
		case <-timer.C:
		}
		if s.model == "test/fail-once" && round == 1 {
			s.Fail(in.Execution.ActivityID, p.Failure{Code: "fake_first_input_failed", Message: "离线测试的首轮执行失败，可在原会话继续"})
			return
		}
		s.Complete(in.Execution.ActivityID, scriptedOutput(s.model, round, in.Text))
	}()
	return r, nil
}

func scriptedOutput(model string, round int, input string) string {
	if model == "test/correct-twice" {
		switch round {
		case 1:
			return "@tina-missing-target 请继续这项工作。"
		case 2:
			return "@tina-missing-target @tina-missing-target 请继续这项工作。"
		}
	}
	if round == 1 && strings.HasPrefix(model, "test/handoff/") {
		if target := strings.TrimPrefix(model, "test/handoff/"); target != "" {
			return "@" + target + " 请接续当前 Thread 的工作。"
		}
	}
	if round == 1 && model == "test/handoff-author" {
		var background struct {
			Trigger struct {
				Author struct {
					Kind string `json:"kind"`
					Name string `json:"name"`
				} `json:"author"`
			} `json:"triggerPost"`
		}
		if json.Unmarshal([]byte(input), &background) == nil && background.Trigger.Author.Kind == "agent" && background.Trigger.Author.Name != "" {
			return "@" + background.Trigger.Author.Name + " 已完成交接检查，请继续。"
		}
	}
	return "已读取 Thread 背景并完成本轮离线执行。"
}
