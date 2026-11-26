package fake

import (
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"strings"
	"sync"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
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
	return newScriptedSession(s.(*Session), o), nil
}
func (d *Scripted) Resume(ctx context.Context, h p.SessionHandle, o engine.OpenOptions) (engine.Session, error) {
	s, err := d.Driver.Resume(ctx, h, o)
	if err != nil {
		return nil, err
	}
	return newScriptedSession(s.(*Session), o), nil
}

func newScriptedSession(session *Session, o engine.OpenOptions) *scriptedSession {
	return &scriptedSession{Session: session, options: o.Config.Options, model: o.Config.Model, toolEnvironment: o.ToolEnvironment, scheduled: map[string]bool{}}
}

type scriptedSession struct {
	*Session
	options         map[string]json.RawMessage
	model           string
	mu              sync.Mutex
	scheduled       map[string]bool
	toolEnvironment map[string]string
	tasks           map[string]*scriptedTask
	interrupted     map[string]bool
	closing         bool
}

type scriptedTask struct {
	cancel context.CancelFunc
	done   chan struct{}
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
	var routerTask struct {
		Task string `json:"task"`
	}
	if strings.HasPrefix(in.Text, "{") {
		json.Unmarshal([]byte(in.Text), &routerTask)
	}
	preparingContext := routerTask.Task == "prepare_worker_context"
	delay := 100
	json.Unmarshal(s.options["delayMs"], &delay)
	if s.model == "test/slow" || s.model == "test/fail-once" || s.model == "test/correct-twice" {
		delay = 1000
	}
	if strings.HasPrefix(s.model, "test/post-") {
		delay = 1000
	}
	if s.model == "test/wait" {
		delay = -1
	}
	if preparingContext {
		delay = 10
	}
	if delay < 0 {
		return r, nil
	} // A controlled running activity for cancellation tests.
	if delay > 60000 {
		delay = 60000
	}
	taskContext, cancelTask := context.WithCancel(context.Background())
	task := &scriptedTask{cancel: cancelTask, done: make(chan struct{})}
	s.mu.Lock()
	if s.closing || s.interrupted[in.Execution.ActivityID] {
		s.mu.Unlock()
		cancelTask()
		return r, nil
	}
	if s.tasks == nil {
		s.tasks = map[string]*scriptedTask{}
	}
	s.tasks[in.Execution.ActivityID] = task
	environment := s.toolEnvironment
	s.mu.Unlock()
	go func() {
		defer close(task.done)
		defer cancelTask()
		timer := time.NewTimer(time.Duration(delay) * time.Millisecond)
		defer timer.Stop()
		select {
		case <-s.done:
			return
		case <-taskContext.Done():
			return
		case <-timer.C:
		}
		if preparingContext {
			s.Complete(in.Execution.ActivityID, "已准备 Worker 首轮上下文。")
			return
		}
		if s.model == "test/fail-once" && round == 1 {
			s.Fail(in.Execution.ActivityID, p.Failure{Code: "fake_first_input_failed", Message: "离线测试的首轮执行失败，可在原会话继续"})
			return
		}
		if round == 1 && (strings.HasPrefix(s.model, "test/post-collaboration/") || s.model == "test/post-retry") {
			if err := s.publishScenario(taskContext, environment, in.Execution.ActivityID); err != nil {
				if taskContext.Err() != nil {
					return
				}
				s.Fail(in.Execution.ActivityID, p.Failure{Code: "fake_post_tool_failed", Message: err.Error()})
				return
			}
		}
		s.Complete(in.Execution.ActivityID, scriptedOutput(s.model, round, in.Text))
	}()
	return r, nil
}

func (s *scriptedSession) SetToolEnvironment(environment map[string]string) error {
	s.Session.mu.Lock()
	defer s.Session.mu.Unlock()
	if s.Session.closed {
		return engine.ErrClosed
	}
	if s.Session.active != nil {
		return engine.ErrConflict
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.toolEnvironment = make(map[string]string, len(environment))
	for key, value := range environment {
		s.toolEnvironment[key] = value
	}
	return nil
}

func (s *scriptedSession) stopTasks(ctx context.Context, activity string) error {
	s.mu.Lock()
	if activity == "" {
		s.closing = true
	} else {
		if s.interrupted == nil {
			s.interrupted = map[string]bool{}
		}
		s.interrupted[activity] = true
	}
	var tasks []*scriptedTask
	for id, task := range s.tasks {
		if activity == "" || activity == id {
			task.cancel()
			tasks = append(tasks, task)
		}
	}
	s.mu.Unlock()
	for _, task := range tasks {
		select {
		case <-task.done:
		case <-ctx.Done():
			return errors.Join(engine.ErrUncertain, ctx.Err())
		}
	}
	return nil
}

func (s *scriptedSession) Close(ctx context.Context) (p.StopEvidence, error) {
	if err := s.stopTasks(ctx, ""); err != nil {
		return p.StopEvidence{Mode: p.InterruptProcess, Root: p.ExitNotApplicable, Workload: p.ExitUnproven}, err
	}
	return s.Session.Close(ctx)
}

func (s *scriptedSession) Interrupt(ctx context.Context, activity string) (p.StopEvidence, error) {
	if err := s.stopTasks(ctx, activity); err != nil {
		return p.StopEvidence{Mode: p.InterruptTurn, Root: p.ExitNotApplicable, Workload: p.ExitUnproven}, err
	}
	return s.Session.Interrupt(ctx, activity)
}

func scriptedOutput(model string, round int, input string) string {
	if model == "test/correct-twice" {
		switch round {
		case 1:
			return "@amadeus-missing-target 请继续这项工作。"
		case 2:
			return "@amadeus-missing-target @amadeus-missing-target 请继续这项工作。"
		}
	}
	if round == 1 && strings.HasPrefix(model, "test/handoff/") {
		if target := strings.TrimPrefix(model, "test/handoff/"); target != "" {
			return "@" + target + " 请接续当前 Thread 的工作。"
		}
	}
	if round == 1 && model == "test/handoff-author" {
		const contextTag = "<execution_context>"
		_, content, ok := strings.Cut(input, contextTag)
		var prompt struct {
			Context string `xml:"execution_context"`
			Trigger struct {
				Author string `xml:"author,attr"`
			} `xml:"trigger_post"`
		}
		var metadata struct {
			MentionTargets []struct {
				Kind string `json:"kind"`
				Name string `json:"name"`
			} `json:"mentionTargets"`
		}
		if ok && xml.Unmarshal([]byte("<prompt>"+contextTag+content+"</prompt>"), &prompt) == nil &&
			json.Unmarshal([]byte(prompt.Context), &metadata) == nil {
			for _, target := range metadata.MentionTargets {
				if target.Kind == "thread_agent" && target.Name == prompt.Trigger.Author {
					return "@" + target.Name + " 已完成交接检查，请继续。"
				}
			}
		}
	}
	return "已读取 Thread 背景并完成本轮离线执行。"
}
