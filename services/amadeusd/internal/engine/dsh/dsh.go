// Package dsh drives the native newline-delimited stdio JSON-RPC protocol.
package dsh

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/process"
)

type Options struct {
	Command     []string                       `json:"command"`
	EntryScript string                         `json:"entryScript,omitempty"`
	Profile     string                         `json:"profile"`
	Provider    string                         `json:"provider"`
	Model       string                         `json:"model"`
	Home        string                         `json:"home"`
	Models      map[string]map[string][]string `json:"models,omitempty"`
}
type Driver struct{ Options Options }

var caps = p.Capabilities{Resume: true, Interrupt: p.InterruptProcess}

func (*Driver) Definition() engine.Definition {
	return engine.Definition{ID: "dsh", Capabilities: caps}
}
func (d *Driver) Probe(ctx context.Context, config p.SessionConfig) (engine.Probe, error) {
	if err := ctx.Err(); err != nil {
		return engine.Probe{}, err
	}
	if len(d.Options.Command) == 0 {
		return engine.Probe{Diagnostic: "dsh command is not configured", Capabilities: caps}, nil
	}
	_, err := exec.LookPath(d.Options.Command[0])
	if _, configErr := d.validateConfig(config); configErr != nil {
		return engine.Probe{Diagnostic: configErr.Error(), Capabilities: caps}, nil
	}
	if err != nil {
		return engine.Probe{Version: "stdio-v1", Diagnostic: err.Error(), Capabilities: caps}, nil
	}
	if script := d.Options.EntryScript; script != "" {
		info, err := os.Stat(script)
		if err != nil {
			return engine.Probe{Version: "stdio-v1", Diagnostic: fmt.Sprintf("dsh entry script: %v", err), Capabilities: caps}, nil
		}
		if !info.Mode().IsRegular() {
			return engine.Probe{Version: "stdio-v1", Diagnostic: fmt.Sprintf("dsh entry script %q is not a regular file", script), Capabilities: caps}, nil
		}
	}
	return engine.Probe{Available: true, Version: "stdio-v1", Diagnostic: "launch program is available; authentication and model access are verified during execution", Capabilities: caps}, nil
}
func (d *Driver) Create(ctx context.Context, o engine.OpenOptions) (engine.Session, error) {
	return d.open(ctx, o, nil)
}
func (d *Driver) Resume(ctx context.Context, h p.SessionHandle, o engine.OpenOptions) (engine.Session, error) {
	return d.open(ctx, o, &h)
}
func (d *Driver) open(ctx context.Context, o engine.OpenOptions, resume *p.SessionHandle) (engine.Session, error) {
	if err := o.Validate(); err != nil {
		return nil, engine.BeforeOpen(err)
	}
	profile, err := d.validateConfig(o.Config)
	if err != nil {
		return nil, engine.BeforeOpen(err)
	}
	cwd, err := filepath.Abs(o.Config.Cwd)
	if err != nil {
		return nil, engine.BeforeOpen(err)
	}
	o.Config.Cwd = cwd
	if len(d.Options.Command) == 0 {
		return nil, engine.BeforeOpen(engine.ErrUnavailable)
	}
	if d.Options.Home == "" {
		return nil, engine.BeforeOpen(errors.New("dsh home is not configured"))
	}
	home, err := filepath.Abs(d.Options.Home)
	if err != nil {
		return nil, engine.BeforeOpen(err)
	}
	launchHome := home
	var router routerLaunch
	if o.Config.Role == "router" {
		router, err = prepareRouterLaunch(home, o.ToolEnvironment)
		if err != nil {
			return nil, engine.BeforeOpen(err)
		}
		launchHome, home, profile = router.home, router.historyRoot, routerProfileName
	}
	started := false
	defer func() {
		if router.home != "" && !started {
			os.RemoveAll(router.home)
		}
	}()
	args := append([]string(nil), d.Options.Command[1:]...)
	if profile != "" {
		args = append(args, "--profile", profile)
	}
	cmd := exec.Command(d.Options.Command[0], args...)
	cmd.Dir = o.Config.Cwd
	cmd.Env = os.Environ()
	for key, value := range o.ToolEnvironment {
		cmd.Env = append(cmd.Env, key+"="+value)
	}
	cmd.Env = append(cmd.Env, "DSH_HOME="+launchHome)
	if router.home != "" {
		cmd.Env = append(cmd.Env, "AMADEUS_ROUTER_HISTORY_ROOT="+router.historyRoot, "AMADEUS_ROUTER_READY_FILE="+router.readyFile)
	}
	stdinRead, stdin, err := os.Pipe()
	if err != nil {
		return nil, engine.BeforeOpen(err)
	}
	stdout, stdoutWrite, err := os.Pipe()
	if err != nil {
		stdinRead.Close()
		stdin.Close()
		return nil, engine.BeforeOpen(err)
	}
	stderr, stderrWrite, err := os.Pipe()
	if err != nil {
		stdinRead.Close()
		stdin.Close()
		stdout.Close()
		stdoutWrite.Close()
		return nil, engine.BeforeOpen(err)
	}
	cmd.Stdin, cmd.Stdout, cmd.Stderr = stdinRead, stdoutWrite, stderrWrite
	scope, err := process.Start(cmd)
	stdinRead.Close()
	stdoutWrite.Close()
	stderrWrite.Close()
	if err != nil {
		stdin.Close()
		stdout.Close()
		stderr.Close()
		cause := fmt.Errorf("start dsh %q: %w", d.Options.Command[0], err)
		var start *process.StartError
		if errors.As(err, &start) {
			if start.BeforeStart {
				return nil, engine.BeforeOpen(cause)
			}
			if start.Stop != nil {
				return nil, engine.FailedOpen(cause, engine.SessionInfo{SessionID: o.SessionID}, *start.Stop)
			}
		}
		return nil, cause
	}
	started = true
	if router.home != "" {
		go func() {
			<-scope.Done()
			os.RemoveAll(router.home)
		}()
	}
	s := &Session{scope: scope, stdin: stdin, updates: make(chan engine.Update, 256), nativeID: "amadeus-" + rand.Text(), info: engine.SessionInfo{SessionID: o.SessionID, InstanceID: rand.Text(), Capabilities: p.Capabilities{Interrupt: p.InterruptProcess}}, commands: map[string]p.Receipt{}, fingerprints: map[string]string{}}
	s.cwd = o.Config.Cwd
	s.home = home
	s.rpc = newRPC(stdin, stdout, stderr, s.onEvent)
	cleanup := func(cause error) (engine.Session, error) {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		proof, closeErr := s.Close(cleanupCtx)
		return nil, engine.FailedOpenSession(errors.Join(cause, closeErr), s, proof)
	}
	model := o.Config.Model
	if model == "" {
		model = d.Options.Model
	}
	init := map[string]any{"cwd": o.Config.Cwd, "provider": d.Options.Provider, "model": model}
	if raw, ok := o.Config.Options[ReasoningEffortOption]; ok {
		init[ReasoningEffortOption] = raw
	}
	callCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if err := s.rpc.call(callCtx, "initialize", init, nil); err != nil {
		return cleanup(fmt.Errorf("initialize dsh: %w", err))
	}
	if router.readyFile != "" {
		if marker, err := os.ReadFile(router.readyFile); err != nil || string(marker) != "ready" {
			return cleanup(fmt.Errorf("dsh did not install Christina's Thread tool"))
		}
	}
	// An invalid argument probes method availability without opening a session or
	// submitting input. Older SDKs report unknown method; their handles remain
	// inspectable, but must not advertise native resume.
	featureErr := s.rpc.call(callCtx, "session/resume", map[string]any{}, nil)
	s.resumeSupported = featureErr != nil && strings.Contains(featureErr.Error(), "session/resume requires a non-empty sessionId")
	if resume != nil {
		if !s.resumeSupported {
			return cleanup(engine.ErrUnsupported)
		}
		if resume.EngineID != "dsh" || resume.SessionID != o.SessionID {
			return cleanup(engine.ErrResumeRejected)
		}
		if resume.Metadata["home"] != home || resume.Metadata["cwd"] != o.Config.Cwd {
			return cleanup(fmt.Errorf("%w: persistence home changed", engine.ErrResumeRejected))
		}
		s.nativeID = resume.NativeID
		if err := s.rpc.call(callCtx, "session/resume", map[string]any{"sessionId": resume.NativeID}, nil); err != nil {
			return cleanup(fmt.Errorf("%w: %v", engine.ErrResumeRejected, err))
		}
		s.setHandle(home)
	}
	go s.watch()
	return s, nil
}

type Session struct {
	mu              sync.Mutex
	infoMu          sync.RWMutex
	info            engine.SessionInfo
	nativeID, home  string
	cwd             string
	scope           *process.Scope
	rpc             *rpc
	updates         chan engine.Update
	active          *p.Input
	prepareSent     bool
	observeWake     chan struct{}
	output          string
	terminal        *nativeTerminal
	usage           p.Usage
	seq             uint64
	closed          bool
	stopProof       p.StopEvidence
	stopping        bool
	resumeSupported bool
	opened          bool
	streamClosed    bool
	stdin           *os.File
	commands        map[string]p.Receipt
	fingerprints    map[string]string
}

type nativeTerminal struct {
	reason  string
	failure *p.Failure
}

func (s *Session) Info() engine.SessionInfo {
	s.infoMu.RLock()
	defer s.infoMu.RUnlock()
	info := s.info
	select {
	case <-s.rpc.done:
		info.Uncertain = true
	default:
	}
	if info.Handle != nil {
		h := *info.Handle
		h.Metadata = map[string]string{"home": s.home, "cwd": s.cwd, "resume": fmt.Sprint(s.resumeSupported)}
		info.Handle = &h
	}
	return info
}
func (s *Session) setHandle(home string) {
	s.infoMu.Lock()
	defer s.infoMu.Unlock()
	s.info.Handle = &p.SessionHandle{EngineID: "dsh", SessionID: s.info.SessionID, NativeID: s.nativeID, Metadata: map[string]string{"home": home, "cwd": s.cwd, "resume": fmt.Sprint(s.resumeSupported)}}
	s.info.Capabilities.Resume = s.resumeSupported
}
func (s *Session) setUncertain(value bool) {
	s.infoMu.Lock()
	s.info.Uncertain = value
	s.infoMu.Unlock()
}
func (s *Session) Updates() <-chan engine.Update { return s.updates }
func (s *Session) Submit(ctx context.Context, in p.Input) (p.Receipt, error) {
	if err := in.Validate(); err != nil {
		return p.Receipt{}, engine.BeforeSubmit(err)
	}
	fingerprint, err := json.Marshal(in)
	if err != nil {
		return p.Receipt{}, engine.BeforeSubmit(err)
	}
	s.mu.Lock()
	if s.closed || s.stopping {
		s.mu.Unlock()
		return p.Receipt{}, engine.BeforeSubmit(engine.ErrClosed)
	}
	if in.Execution.SessionID != s.info.SessionID || in.InstanceID != s.info.InstanceID {
		s.mu.Unlock()
		return p.Receipt{}, engine.BeforeSubmit(engine.ErrConflict)
	}
	if prior, ok := s.commands[in.CommandID]; ok {
		if s.fingerprints[in.CommandID] != string(fingerprint) {
			s.mu.Unlock()
			return p.Receipt{}, engine.BeforeSubmit(engine.ErrConflict)
		}
		s.mu.Unlock()
		return prior, nil
	}
	if s.info.Uncertain {
		s.mu.Unlock()
		return p.Receipt{}, engine.BeforeSubmit(engine.ErrUncertain)
	}
	if s.active != nil {
		s.mu.Unlock()
		return p.Receipt{}, engine.BeforeSubmit(engine.ErrConflict)
	}
	s.active = &in
	s.observeWake = make(chan struct{}, 1)
	s.output = ""
	s.terminal = nil
	s.usage = p.Usage{}
	s.fingerprints[in.CommandID] = string(fingerprint)
	s.commands[in.CommandID] = p.Receipt{CommandID: in.CommandID, Execution: in.Execution, InstanceID: in.InstanceID, Admission: p.Admitted}
	if s.info.Handle != nil && !s.opened {
		s.publishOpened()
	}
	s.mu.Unlock()
	callCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if err := s.prepare(callCtx, &in); err != nil {
		return s.reject(&in, p.PhasePrepare, "native_session_prepare_failed", "dsh 无法准备会话，请检查引擎和会话存储配置。", err), nil
	}
	s.mu.Lock()
	canSubmit := s.active == &in && !s.stopping && !s.streamClosed
	s.mu.Unlock()
	if !canSubmit {
		return s.reject(&in, p.PhaseSubmit, "native_prompt_not_sent", "dsh 会话已停止，本轮输入未发送。", engine.ErrClosed), nil
	}
	params := map[string]any{"sessionId": s.nativeID, "contentBlocks": []map[string]string{{"type": "text", "text": in.Text}}}
	err = s.rpc.callObserved(callCtx, "session/prompt", params, nil, func(reply rpcReply) { s.acceptPrompt(&in, reply) }, true)
	if rpcNotSent(err) {
		return s.reject(&in, p.PhaseSubmit, "native_prompt_not_sent", "本轮输入未发送给 dsh。", err), nil
	}

	s.mu.Lock()
	receipt := s.commands[in.CommandID]
	if receipt.Admission != p.Accepted {
		if err == nil {
			err = errors.New("session/prompt returned no valid messageId")
		}
		receipt.Admission = p.Unknown
		receipt.Phase = p.PhaseSubmit
		receipt.Handle = s.info.Handle
		receipt.Failure = &p.Failure{Code: "native_acceptance_unknown", Message: err.Error(), UserMessage: "无法确认 dsh 是否收到了本轮输入。"}
		s.commands[in.CommandID] = receipt
	}
	wake := s.observeWake
	canObserve := s.active == &in && !s.stopping && !s.streamClosed
	s.mu.Unlock()
	// The call context only limits admission. Work, including managed native
	// descendants and later root turns, continues until the SDK proves idle.
	if canObserve {
		go s.wait(&in, wake)
	}
	return receipt, nil
}

func (s *Session) prepare(ctx context.Context, input *p.Input) error {
	s.mu.Lock()
	prepared := s.info.Handle != nil
	s.mu.Unlock()
	if prepared {
		return nil
	}
	// The SDK creates the native session here without queuing model input.
	var directory struct {
		Cwd string `json:"cwd"`
	}
	err := s.rpc.call(ctx, "session/working-directory/get", map[string]string{"sessionId": s.nativeID}, &directory)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.prepareSent = s.prepareSent || !rpcNotSent(err)
	if err != nil {
		return err
	}
	if directory.Cwd == "" {
		return errors.New("session/working-directory/get returned no working directory")
	}
	s.setHandle(s.home)
	if s.active == input && !s.streamClosed && !s.opened {
		s.publishOpened()
	}
	return nil
}

func (s *Session) reject(input *p.Input, phase p.ExecutionPhase, code, userMessage string, cause error) p.Receipt {
	s.mu.Lock()
	defer s.mu.Unlock()
	receipt := p.Receipt{CommandID: input.CommandID, Execution: input.Execution, InstanceID: input.InstanceID, Admission: p.Rejected,
		Phase: phase, Failure: &p.Failure{Code: code, Message: cause.Error(), UserMessage: userMessage}, Handle: s.info.Handle, SessionNotCreated: !s.prepareSent && s.info.Handle == nil}
	if s.active == input {
		s.active = nil
	}
	s.commands[input.CommandID] = receipt
	return receipt
}

func (s *Session) acceptPrompt(input *p.Input, reply rpcReply) {
	var message struct {
		ID string `json:"messageId"`
	}
	if reply.Error != nil || json.Unmarshal(reply.Result, &message) != nil || message.ID == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.active != input || s.streamClosed {
		return
	}
	receipt := p.Receipt{CommandID: input.CommandID, Execution: input.Execution, InstanceID: input.InstanceID, Admission: p.Accepted,
		NativeMessageID: message.ID, Handle: s.info.Handle}
	s.commands[input.CommandID] = receipt
	// The original call may have timed out, so publish the receipt independently.
	s.updates <- engine.Update{Receipt: &receipt}
}

func (s *Session) wait(input *p.Input, wake <-chan struct{}) {
	var lastFailure p.Failure
	for attempt := 0; ; attempt++ {
		select {
		case <-wake:
		default:
		}
		var settled bool
		err := s.rpc.callObserved(context.Background(), "session/wait", map[string]string{"sessionId": s.nativeID}, nil, func(reply rpcReply) {
			// Freeze at the response boundary before processing later notifications.
			var idle map[string]json.RawMessage
			if reply.Error == nil && json.Unmarshal(reply.Result, &idle) == nil && idle != nil {
				settled = s.completeWait(input)
			}
		}, false)
		if settled {
			return
		}
		failure := p.Failure{Code: "native_terminal_missing", Message: "session/wait returned without a valid terminal event", UserMessage: "暂时无法确认 dsh 是否已完成本轮。"}
		if err != nil {
			failure.Code, failure.Message = "native_wait_failed", err.Error()
		}
		if !s.reportWaitIssue(input, failure, failure != lastFailure) {
			return
		}
		lastFailure = failure
		if attempt < 2 {
			timer := time.NewTimer(time.Duration(attempt+1) * 100 * time.Millisecond)
			select {
			case <-s.rpc.done:
				timer.Stop()
				return
			case <-timer.C:
			}
			continue
		}
		// Once these retries are exhausted, a later turn/end can trigger a new
		// observation without resubmitting work or polling an idle process.
		select {
		case <-s.rpc.done:
			return
		case <-wake:
			attempt = -1
		}
	}
}

func (s *Session) reportWaitIssue(input *p.Input, failure p.Failure, publish bool) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.active != input || s.stopping || s.streamClosed {
		return false
	}
	s.setUncertain(true)
	if publish {
		s.publishObservationIssue(input, failure, nil)
	}
	return true
}

// Called with s.mu held.
func (s *Session) publishObservationIssue(input *p.Input, failure p.Failure, stop *p.StopEvidence) {
	s.updates <- engine.Update{Issue: &p.ExecutionIssue{CommandID: input.CommandID, Execution: input.Execution,
		InstanceID: input.InstanceID, Phase: p.PhaseObserve, Failure: failure, Stop: stop}}
}

func (s *Session) completeWait(input *p.Input) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.streamClosed || s.active != input {
		return true
	}
	if s.terminal == nil || s.terminal.reason == "" {
		return false
	}
	s.setUncertain(false)
	if s.terminal.reason == "completed" {
		s.finish(p.Completed, nil, nil)
	} else {
		s.finish(p.Failed, s.terminal.failure, nil)
	}
	return true
}

// Called only with s.mu held, when the native stream is finished.
func (s *Session) closeUpdates() {
	if !s.streamClosed {
		s.streamClosed = true
		close(s.updates)
	}
}
func (s *Session) event(kind p.EventKind) *p.Event {
	s.seq++
	return &p.Event{Execution: s.active.Execution, InstanceID: s.info.InstanceID, CommandID: s.active.CommandID, Seq: s.seq, OccurredAt: time.Now().UTC(), Kind: kind}
}

// Called only with s.mu held, after the native identity has been confirmed.
func (s *Session) publishOpened() {
	s.opened = true
	event := s.event(p.SessionOpened)
	event.Handle = s.info.Handle
	s.updates <- engine.Update{Event: event}
}
func (s *Session) finish(state p.TerminalState, failure *p.Failure, stop *p.StopEvidence) {
	if s.active == nil || s.streamClosed {
		return
	}
	s.seq++
	usage := s.usage
	s.updates <- engine.Update{Result: &p.Result{Execution: s.active.Execution, InstanceID: s.info.InstanceID, CommandID: s.active.CommandID, Seq: s.seq, OccurredAt: time.Now().UTC(), State: state, Output: s.output, Failure: failure, Stop: stop, Handle: s.info.Handle, Usage: &usage}}
	s.active = nil
}
func (s *Session) onEvent(params json.RawMessage) {
	var notification struct {
		SessionID string `json:"sessionId"`
		Event     struct {
			Type string          `json:"type"`
			Data json.RawMessage `json:"data"`
		} `json:"event"`
	}
	if json.Unmarshal(params, &notification) != nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.streamClosed || s.active == nil || notification.SessionID != s.nativeID {
		return
	}
	var data struct {
		Reason struct {
			Kind  string     `json:"kind"`
			Error *p.Failure `json:"error"`
		} `json:"reason"`
		Message struct {
			Content []struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content"`
			ToolCallID string `json:"toolCallId"`
			IsError    bool   `json:"isError"`
		} `json:"message"`
		CallID    string          `json:"callId"`
		Name      string          `json:"name"`
		Arguments json.RawMessage `json:"arguments"`
		Usage     *p.Usage        `json:"usage"`
	}
	if json.Unmarshal(notification.Event.Data, &data) != nil {
		return
	}
	text := strings.Builder{}
	for _, block := range data.Message.Content {
		if block.Type == "text" {
			text.WriteString(block.Text)
		}
	}
	switch notification.Event.Type {
	case "turn/start":
		s.terminal = nil
		s.setHandle(s.home)
		if !s.opened {
			s.publishOpened()
		}
		s.updates <- engine.Update{Event: s.event(p.ActivityStarted)}
	case "assistant/message":
		s.output = text.String()
		if text.Len() > 0 {
			event := s.event(p.MessageText)
			event.Text = s.output
			s.updates <- engine.Update{Event: event}
		}
		if data.Usage != nil && data.Usage.Validate() == nil {
			s.usage.InputTokens += data.Usage.InputTokens
			s.usage.OutputTokens += data.Usage.OutputTokens
			event := s.event(p.UsageReported)
			event.Usage = data.Usage
			s.updates <- engine.Update{Event: event}
		}
	case "tool/call":
		if data.CallID != "" && data.Name != "" {
			event := s.event(p.ToolCall)
			event.Tool = &p.Tool{CallID: data.CallID, Name: data.Name, Input: data.Arguments}
			s.updates <- engine.Update{Event: event}
		}
	case "tool/result":
		if data.Message.ToolCallID != "" {
			event := s.event(p.ToolResult)
			event.Tool = &p.Tool{CallID: data.Message.ToolCallID, Output: text.String(), IsError: data.Message.IsError}
			s.updates <- engine.Update{Event: event}
		}
	case "turn/end":
		if data.Reason.Kind == "" {
			return
		}
		failure := &p.Failure{Code: "native_" + data.Reason.Kind, Message: "dsh turn ended with reason " + data.Reason.Kind, UserMessage: "dsh 本轮执行失败。"}
		if data.Reason.Error != nil && data.Reason.Error.Message != "" {
			failure.Message += ": " + data.Reason.Error.Message
		}
		s.terminal = &nativeTerminal{reason: data.Reason.Kind, failure: failure}
		select {
		case s.observeWake <- struct{}{}:
		default:
		}
	}
}
func (s *Session) watch() {
	<-s.scope.Done()
	// Drain the native pipe before deciding that a terminal event was missing.
	<-s.rpc.done
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.stopping || s.streamClosed {
		return
	}
	proof := s.scope.Evidence()
	if s.active != nil {
		failure := p.Failure{Code: "engine_exited", Message: "dsh exited before a native terminal result", UserMessage: "dsh 已退出，本轮没有可确认的执行结果。"}
		if err := s.scope.WaitError(); err != nil {
			failure.Message += ": " + err.Error()
			failure.UserMessage = "dsh 意外退出，本轮没有可确认的执行结果。"
		}
		s.publishObservationIssue(s.active, failure, &proof)
	}
	if proof.ConfirmsStop() {
		// The workload is already gone. Close the transport and release the
		// process scope before the executor drops its reference to this instance.
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		s.scope.Stop(ctx)
		cancel()
		s.stdin.Close()
		s.stopProof, s.closed = proof, true
	}
	s.closeUpdates()
}
func (s *Session) Interrupt(ctx context.Context, activityID string) (p.StopEvidence, error) {
	s.mu.Lock()
	if s.active == nil || s.active.Execution.ActivityID != activityID {
		s.mu.Unlock()
		return p.StopEvidence{}, engine.ErrStaleActivity
	}
	s.stopping = true
	s.mu.Unlock()
	return s.Close(ctx)
}
func (s *Session) Close(ctx context.Context) (p.StopEvidence, error) {
	// Stop is deliberately process-scoped. No session-cancel claim is made for
	// dsh versions whose public SDK has no activity interrupt method.
	s.mu.Lock()
	if s.closed {
		proof := s.stopProof
		s.mu.Unlock()
		return proof, nil
	}
	s.stopping = true
	s.mu.Unlock()
	select {
	case <-s.scope.Done():
	default:
		grace, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
		s.rpc.call(grace, "shutdown", nil, nil)
		cancel()
	}
	proof, err := s.scope.Stop(ctx)
	s.stdin.Close()
	if proof.ConfirmsStop() {
		// A final reply may already be in stdout when the workload exits.
		select {
		case <-s.rpc.done:
		case <-ctx.Done():
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.closed && proof.ConfirmsStop() {
		s.stopProof, s.closed = proof, true
		s.closeUpdates()
	}
	return proof, err
}

var _ engine.Driver = (*Driver)(nil)
var _ engine.Resumer = (*Driver)(nil)
var _ engine.Interrupter = (*Session)(nil)

func (d *Driver) validateConfig(config p.SessionConfig) (string, error) {
	if config.SystemPrompt != "" {
		return "", fmt.Errorf("%w: native SDK does not expose a systemPrompt parameter", engine.ErrUnsupported)
	}
	profile := d.Options.Profile
	for key, value := range config.Options {
		switch key {
		case ProfileOption:
			selected, err := ParseProfile(value)
			if err != nil {
				return "", err
			}
			profile = selected
		case ReasoningEffortOption:
			if _, err := ParseReasoningEffort(value); err != nil {
				return "", err
			}
		case "maxTokens":
			// Frozen dispatches may still carry the retired setting.
		default:
			return "", fmt.Errorf("%w: dsh option %q", engine.ErrUnsupported, key)
		}
	}
	return profile, nil
}
