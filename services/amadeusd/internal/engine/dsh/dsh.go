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
	Command  []string `json:"command"`
	Profile  string   `json:"profile"`
	Provider string   `json:"provider"`
	Model    string   `json:"model"`
	Home     string   `json:"home"`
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
	if configErr := validateConfig(config); configErr != nil {
		return engine.Probe{Diagnostic: configErr.Error(), Capabilities: caps}, nil
	}
	if err != nil {
		return engine.Probe{Version: "stdio-v1", Diagnostic: err.Error(), Capabilities: caps}, nil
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
	if err := validateConfig(o.Config); err != nil {
		return nil, engine.BeforeOpen(err)
	}
	cwd, err := filepath.Abs(o.Config.Cwd)
	if err != nil {
		return nil, engine.BeforeOpen(err)
	}
	o.Config.Cwd = cwd
	home := d.Options.Home
	if home == "" {
		home = os.Getenv("DSH_HOME")
	}
	if home == "" {
		userHome, err := os.UserHomeDir()
		if err != nil {
			return nil, engine.BeforeOpen(err)
		}
		home = filepath.Join(userHome, ".dsh")
	}
	home, err = filepath.Abs(home)
	if err != nil {
		return nil, engine.BeforeOpen(err)
	}
	if len(d.Options.Command) == 0 {
		return nil, engine.BeforeOpen(engine.ErrUnavailable)
	}
	args := append([]string(nil), d.Options.Command[1:]...)
	if d.Options.Profile != "" {
		args = append(args, "--profile", d.Options.Profile)
	}
	cmd := exec.Command(d.Options.Command[0], args...)
	cmd.Dir = o.Config.Cwd
	cmd.Env = os.Environ()
	cmd.Env = append(cmd.Env, "DSH_HOME="+home)
	for key, value := range o.ToolEnvironment {
		cmd.Env = append(cmd.Env, key+"="+value)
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
	s := &Session{scope: scope, stdin: stdin, updates: make(chan engine.Update, 256), nativeID: "amadeus-" + rand.Text(), info: engine.SessionInfo{SessionID: o.SessionID, InstanceID: rand.Text(), Capabilities: p.Capabilities{Interrupt: p.InterruptProcess}}, commands: map[string]p.Receipt{}, fingerprints: map[string]string{}}
	s.cwd = o.Config.Cwd
	s.home = home
	s.rpc = newRPC(stdin, stdout, stderr, s.onEvent)
	cleanup := func(cause error) (engine.Session, error) {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		proof, closeErr := s.Close(cleanupCtx)
		return nil, engine.FailedOpen(errors.Join(cause, closeErr), s.Info(), proof)
	}
	model := o.Config.Model
	if model == "" {
		model = d.Options.Model
	}
	if model == "" {
		model = "deepseek-flash"
	}
	provider := d.Options.Provider
	if provider == "" {
		provider = "deepseek-official"
	}
	init := map[string]any{"cwd": o.Config.Cwd, "provider": provider, "model": model, "reasoningEffort": "off", "maxTokens": 8192}
	for _, key := range []string{"reasoningEffort", "maxTokens"} {
		if raw, ok := o.Config.Options[key]; ok {
			var value any
			if err := json.Unmarshal(raw, &value); err != nil {
				return cleanup(err)
			}
			init[key] = value
		}
	}
	callCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if err := s.rpc.call(callCtx, "initialize", init, nil); err != nil {
		return cleanup(fmt.Errorf("initialize dsh: %w", err))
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
	info            engine.SessionInfo
	nativeID, home  string
	cwd             string
	scope           *process.Scope
	rpc             *rpc
	updates         chan engine.Update
	active          *p.Input
	output          string
	terminal        *nativeTerminal
	usage           p.Usage
	seq             uint64
	closed          bool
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
	s.mu.Lock()
	defer s.mu.Unlock()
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
	s.info.Handle = &p.SessionHandle{EngineID: "dsh", SessionID: s.info.SessionID, NativeID: s.nativeID, Metadata: map[string]string{"home": home, "cwd": s.cwd, "resume": fmt.Sprint(s.resumeSupported)}}
	s.info.Capabilities.Resume = s.resumeSupported
}
func (s *Session) Updates() <-chan engine.Update { return s.updates }
func (s *Session) Submit(ctx context.Context, in p.Input) (p.Receipt, error) {
	if err := ctx.Err(); err != nil {
		return p.Receipt{}, err
	}
	if err := in.Validate(); err != nil {
		return p.Receipt{}, err
	}
	fingerprint, err := json.Marshal(in)
	if err != nil {
		return p.Receipt{}, err
	}
	s.mu.Lock()
	if s.closed || s.stopping {
		s.mu.Unlock()
		return p.Receipt{}, engine.ErrClosed
	}
	if s.info.Uncertain {
		s.mu.Unlock()
		return p.Receipt{}, engine.ErrUncertain
	}
	if in.Execution.SessionID != s.info.SessionID || in.InstanceID != s.info.InstanceID {
		s.mu.Unlock()
		return p.Receipt{}, engine.ErrConflict
	}
	if prior, ok := s.commands[in.CommandID]; ok {
		if s.fingerprints[in.CommandID] != string(fingerprint) {
			s.mu.Unlock()
			return p.Receipt{}, engine.ErrConflict
		}
		s.mu.Unlock()
		return prior, nil
	}
	if s.active != nil {
		s.mu.Unlock()
		return p.Receipt{}, engine.ErrConflict
	}
	s.active = &in
	s.output = ""
	s.terminal = nil
	s.usage = p.Usage{}
	s.fingerprints[in.CommandID] = string(fingerprint)
	s.commands[in.CommandID] = p.Receipt{CommandID: in.CommandID, Execution: in.Execution, InstanceID: in.InstanceID, Admission: p.Admitted}
	if s.info.Handle != nil && !s.opened {
		s.publishOpened()
	}
	s.mu.Unlock()
	var reply struct {
		MessageID string `json:"messageId"`
	}
	err = s.rpc.call(ctx, "session/prompt", map[string]any{"sessionId": s.nativeID, "contentBlocks": []map[string]string{{"type": "text", "text": in.Text}}}, &reply)
	receipt := p.Receipt{CommandID: in.CommandID, Execution: in.Execution, InstanceID: in.InstanceID, Admission: p.Unknown}
	if err != nil || reply.MessageID == "" {
		receipt.Failure = &p.Failure{Code: "native_acceptance_unknown", Message: "native prompt acceptance requires reconciliation"}
		if err != nil {
			receipt.Failure.Message += ": " + err.Error()
		}
	} else {
		receipt.Admission = p.Accepted
	}
	s.mu.Lock()
	if receipt.Admission == p.Accepted {
		// A queued message confirms that the SDK created this exact session even
		// when its first turn has not started yet.
		s.setHandle(s.home)
		if s.active == &in && !s.closed && !s.streamClosed && !s.opened {
			s.publishOpened()
		}
		receipt.Handle = s.info.Handle
	}
	s.commands[in.CommandID] = receipt
	s.mu.Unlock()
	// The call context only limits admission. Work, including managed native
	// descendants and later root turns, continues until the SDK proves idle.
	go s.wait(&in)
	return receipt, nil
}

func (s *Session) wait(input *p.Input) {
	var once sync.Once
	complete := func(failed bool) {
		once.Do(func() { s.completeWait(input, failed) })
	}
	err := s.rpc.callObserved(context.Background(), "session/wait", map[string]any{"sessionId": s.nativeID}, nil, func(reply rpcReply) {
		// Freeze at the response boundary before the read loop admits any later
		// notifications. No native call is made from this callback.
		complete(reply.Error != nil)
	})
	if err == nil {
		return
	}
	select {
	case <-s.rpc.done:
		// The process watcher owns actual exit evidence. A broken transport
		// alone remains uncertain until that evidence becomes available.
		return
	default:
	}
	complete(true)
}

func (s *Session) completeWait(input *p.Input, failed bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.stopping || s.streamClosed || s.active != input {
		return
	}
	if failed || s.terminal == nil || s.terminal.reason == "" {
		// A failed observation cannot prove that model work ended. Closing only
		// the fact stream lets runtime persist Unknown while retaining resources.
		s.info.Uncertain = true
		s.closeUpdates()
		return
	}
	if s.terminal.reason == "completed" {
		s.finish(p.Completed, nil, nil)
	} else {
		s.finish(p.Failed, s.terminal.failure, nil)
	}
}

// Called only with s.mu held. Native notifications may outlive a failed wait.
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
		failure := &p.Failure{Code: "native_" + data.Reason.Kind, Message: "dsh turn ended with reason " + data.Reason.Kind}
		if data.Reason.Error != nil && data.Reason.Error.Message != "" {
			failure.Message += ": " + data.Reason.Error.Message
		}
		s.terminal = &nativeTerminal{reason: data.Reason.Kind, failure: failure}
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
	if s.active != nil {
		proof := s.scope.Evidence()
		s.finish(p.Failed, &p.Failure{Code: "engine_exited", Message: "dsh exited before a native terminal result"}, &proof)
	}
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
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.closed && proof.ConfirmsStop() {
		if s.active != nil {
			s.finish(p.Cancelled, nil, &proof)
		}
		s.closed = true
		s.closeUpdates()
	}
	return proof, err
}

var _ engine.Driver = (*Driver)(nil)
var _ engine.Resumer = (*Driver)(nil)
var _ engine.Interrupter = (*Session)(nil)

func validateConfig(config p.SessionConfig) error {
	if config.SystemPrompt != "" {
		return fmt.Errorf("%w: native SDK does not expose a systemPrompt parameter", engine.ErrUnsupported)
	}
	for key := range config.Options {
		if key != "reasoningEffort" && key != "maxTokens" {
			return fmt.Errorf("%w: dsh option %q", engine.ErrUnsupported, key)
		}
	}
	return nil
}
