package codex

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/process"
)

type session struct {
	scope         *process.Scope
	rpc           *rpc
	cwd, model    string
	effort        json.RawMessage
	networkAccess bool
	router        *routerTools
	updates       chan engine.Update
	interrupted   chan struct{}
	stopping      chan struct{}
	mu            sync.Mutex
	info          engine.SessionInfo
	activity      *activity
	closing       bool
	stopProof     *p.StopEvidence
}

// Each process receives one Amadeus input. Reopening the native thread allows
// the next input to bring its own workspace and collaboration tool identity.
type activity struct {
	input       p.Input
	submitted   chan struct{}
	receipt     p.Receipt
	turnID      string
	finalText   string
	unphased    string
	seq         uint64
	started     bool
	terminal    bool
	interrupted bool
}

func (r *rpc) initialize(ctx context.Context, experimental bool) error {
	client := map[string]string{"name": "amadeus", "title": "Amadeus", "version": "1"}
	initialize := map[string]any{"clientInfo": client}
	if experimental {
		initialize["capabilities"] = map[string]bool{"experimentalApi": true}
	}
	if _, err := r.call(ctx, "initialize", initialize, nil, nil); err != nil {
		return err
	}
	if _, err := r.write(ctx, rpcMessage{Method: "initialized"}); err != nil {
		return fmt.Errorf("initialized: %w", err)
	}
	return nil
}

func (s *session) openThread(ctx context.Context, environment map[string]string, resume *p.SessionHandle, home string) error {
	if err := s.rpc.initialize(ctx, s.router != nil); err != nil {
		return err
	}
	params := map[string]any{"cwd": s.cwd, "approvalPolicy": "never", "sandbox": "workspace-write"}
	if s.model != "" {
		params["model"] = s.model
	}
	if len(environment) > 0 {
		// This also forwards the variables after Codex's inherited environment filtering.
		params["config"] = map[string]any{"shell_environment_policy.set": environment}
	}
	if s.router != nil {
		params["sandbox"] = "read-only"
		config, err := s.routerCodexConfig(ctx)
		if err != nil {
			return err
		}
		params["config"] = config
	}
	method := "thread/start"
	if resume == nil {
		params["ephemeral"] = false
		if s.router != nil {
			params["dynamicTools"] = routerToolDefinitions
		}
	} else {
		method = "thread/resume"
		params["threadId"], params["excludeTurns"] = resume.NativeID, true
	}
	var result struct {
		Thread struct {
			ID string `json:"id"`
		} `json:"thread"`
	}
	if _, err := s.rpc.call(ctx, method, params, &result, nil); err != nil {
		if resume != nil {
			return fmt.Errorf("%w: %w", engine.ErrResumeRejected, err)
		}
		return err
	}
	switch {
	case result.Thread.ID == "":
		return fmt.Errorf("%s returned no Codex thread ID", method)
	case resume != nil && resume.NativeID != result.Thread.ID:
		return engine.ErrResumeRejected
	}
	s.mu.Lock()
	metadata := map[string]string{"cwd": s.cwd, "home": home}
	if s.router != nil {
		metadata["role"] = "router"
	}
	s.info.Handle = &p.SessionHandle{EngineID: "codex", SessionID: s.info.SessionID, NativeID: result.Thread.ID,
		Metadata: metadata}
	s.mu.Unlock()
	return nil
}

func (s *session) Info() engine.SessionInfo {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.info
}

func (s *session) Updates() <-chan engine.Update { return s.updates }

func (s *session) Submit(ctx context.Context, input p.Input) (p.Receipt, error) {
	if err := input.Validate(); err != nil {
		return p.Receipt{}, engine.BeforeSubmit(err)
	}
	s.mu.Lock()
	if input.Execution.SessionID != s.info.SessionID || input.InstanceID != s.info.InstanceID {
		s.mu.Unlock()
		return p.Receipt{}, engine.BeforeSubmit(engine.ErrConflict)
	}
	if previous := s.activity; previous != nil {
		s.mu.Unlock()
		if previous.input != input {
			return p.Receipt{}, engine.BeforeSubmit(engine.ErrConflict)
		}
		select {
		case <-previous.submitted:
			s.mu.Lock()
			defer s.mu.Unlock()
			return previous.receipt, nil
		case <-ctx.Done():
			return p.Receipt{}, ctx.Err()
		}
	}
	if s.closing || s.info.Handle == nil {
		s.mu.Unlock()
		return p.Receipt{}, engine.BeforeSubmit(engine.ErrClosed)
	}
	handle := s.info.Handle
	a := &activity{input: input, submitted: make(chan struct{}), receipt: p.Receipt{
		CommandID: input.CommandID, Execution: input.Execution, InstanceID: input.InstanceID, Handle: handle,
	}}
	s.activity = a
	s.mu.Unlock()

	params := map[string]any{
		"threadId": handle.NativeID, "input": []map[string]string{{"type": "text", "text": input.Text}},
		"cwd": s.cwd, "approvalPolicy": "never",
		"sandboxPolicy": map[string]any{
			"type": "workspaceWrite", "writableRoots": []string{s.cwd}, "networkAccess": s.networkAccess,
			"excludeTmpdirEnvVar": true, "excludeSlashTmp": true,
		},
	}
	if len(s.effort) > 0 {
		params["effort"] = s.effort
	}
	if s.router != nil {
		params["sandboxPolicy"] = map[string]any{"type": "readOnly", "networkAccess": false}
	}
	call, cancel := context.WithTimeout(ctx, rpcTimeout)
	defer cancel()
	sent, err := s.rpc.call(call, "turn/start", params, nil, s.acceptReply)
	s.mu.Lock()
	defer s.mu.Unlock()
	defer close(a.submitted)
	if a.receipt.Admission != p.Accepted {
		a.receipt.Admission = p.Unknown
		a.receipt.Phase = p.PhaseSubmit
		if err == nil {
			err = errors.New("turn/start returned no Codex turn ID")
		}
		a.receipt.Failure = &p.Failure{
			Code: "codex_acceptance_unknown", Message: err.Error(), UserMessage: "无法确认 Codex 是否收到本轮输入。",
		}
		if !sent {
			a.receipt.Admission = p.Rejected
			a.receipt.Failure = &p.Failure{
				Code: "codex_input_not_sent", Message: err.Error(), UserMessage: "本轮输入未发送给 Codex。",
			}
		}
	}
	return a.receipt, nil
}

type turn struct {
	ID     string `json:"id"`
	Status string `json:"status"`
	Error  *struct {
		Message string `json:"message"`
	} `json:"error"`
}

func (s *session) acceptReply(reply rpcMessage) {
	var response struct {
		Turn turn `json:"turn"`
	}
	if reply.Error != nil || json.Unmarshal(reply.Result, &response) != nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.acceptTurn(response.Turn)
}

// The dedicated connection has only one turn/start. A matching turn/started
// notification can establish acceptance before or without its RPC response.
func (s *session) acceptTurn(observed turn) {
	a := s.activity
	if observed.ID == "" || a == nil || a.turnID != "" || a.receipt.Admission == p.Rejected {
		return
	}
	switch observed.Status {
	case "inProgress", "completed", "failed", "interrupted":
	default:
		return
	}
	a.turnID = observed.ID
	a.receipt.Admission, a.receipt.Phase, a.receipt.Failure = p.Accepted, "", nil
	receipt := a.receipt
	s.updates <- engine.Update{Receipt: &receipt}
}

func (s *session) notify(method string, params json.RawMessage) {
	switch method {
	case "turn/started", "item/completed", "turn/completed":
	default:
		return
	}
	var note struct {
		ThreadID string `json:"threadId"`
		TurnID   string `json:"turnId"`
		Turn     turn   `json:"turn"`
		Item     struct {
			Type  string `json:"type"`
			Phase string `json:"phase"`
			Text  string `json:"text"`
		} `json:"item"`
	}
	if json.Unmarshal(params, &note) != nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	a := s.activity
	if a == nil || a.terminal || a.interrupted || note.ThreadID != s.info.Handle.NativeID {
		return
	}
	switch method {
	case "turn/started":
		s.acceptTurn(note.Turn)
		if a.turnID != "" && a.turnID == note.Turn.ID && note.Turn.Status == "inProgress" && !a.started {
			a.started = true
			a.seq++
			s.updates <- engine.Update{Event: &p.Event{
				Execution: a.input.Execution, CommandID: a.input.CommandID, InstanceID: a.input.InstanceID,
				Seq: a.seq, OccurredAt: time.Now(), Kind: p.ActivityStarted,
			}}
		}
	case "item/completed":
		if a.turnID == "" || a.turnID != note.TurnID || note.Item.Type != "agentMessage" || strings.TrimSpace(note.Item.Text) == "" {
			return
		}
		switch note.Item.Phase {
		case "final_answer":
			a.finalText = note.Item.Text
		case "":
			a.unphased = note.Item.Text
		}
	case "turn/completed":
		if a.turnID != "" && a.turnID == note.Turn.ID {
			s.complete(a, note.Turn)
		}
	}
}

func (s *session) complete(a *activity, observed turn) {
	switch observed.Status {
	case "completed":
		answer := a.finalText
		if answer == "" {
			answer = a.unphased
		}
		if answer != "" {
			s.terminal(a, p.Completed, answer, nil, nil)
		} else {
			s.terminal(a, p.Failed, "", &p.Failure{
				Code: "codex_final_answer_missing", Message: "Codex completed without a final or unphased agent message",
				UserMessage: "Codex 已结束，但没有返回最终答复。",
			}, nil)
		}
	case "failed":
		message := "Codex reported a failed turn"
		if observed.Error != nil && observed.Error.Message != "" {
			message = observed.Error.Message
		}
		s.terminal(a, p.Failed, "", &p.Failure{
			Code: "codex_turn_failed", Message: message, UserMessage: "Codex 执行失败。",
		}, nil)
	case "interrupted":
		a.interrupted = true
		close(s.interrupted)
	}
}

func (s *session) terminal(a *activity, state p.TerminalState, output string, failure *p.Failure, proof *p.StopEvidence) {
	a.terminal = true
	a.seq++
	s.updates <- engine.Update{Result: &p.Result{
		Execution: a.input.Execution, CommandID: a.input.CommandID, InstanceID: a.input.InstanceID,
		Seq: a.seq, OccurredAt: time.Now(), State: state, Output: output, Failure: failure,
		Handle: s.info.Handle, Stop: proof,
	}}
}

func (s *session) watch() {
	defer s.rpc.stderr.Close()
	select {
	case <-s.rpc.done:
	case <-s.scope.Done():
	case <-s.interrupted:
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	proof, stopErr := s.Close(ctx)
	// On an unconfirmed stop the transport may still be live. Close it before
	// publishing the last fact so the reader cannot send into a closed stream.
	s.rpc.stdout.Close()
	<-s.rpc.done
	s.mu.Lock()
	a := s.activity
	s.mu.Unlock()
	if a != nil {
		<-a.submitted
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	defer close(s.updates)
	if a == nil || a.terminal || a.receipt.Admission == p.Rejected {
		return
	}
	if a.interrupted && proof.ConfirmsStop() {
		s.terminal(a, p.Cancelled, "", nil, &proof)
		return
	}
	s.info.Uncertain = true
	cause := errors.Join(s.rpc.cause(), s.scope.WaitError(), stopErr)
	s.updates <- engine.Update{Issue: &p.ExecutionIssue{
		Execution: a.input.Execution, CommandID: a.input.CommandID, InstanceID: a.input.InstanceID,
		Phase: p.PhaseObserve, Stop: &proof,
		Failure: p.Failure{Code: "codex_observation_lost", Message: cause.Error(), UserMessage: "Codex 执行连接已关闭，结果需要核实。"},
	}}
}

func (s *session) Interrupt(ctx context.Context, activityID string) (p.StopEvidence, error) {
	s.mu.Lock()
	a := s.activity
	s.mu.Unlock()
	if a == nil || a.input.Execution.ActivityID != activityID {
		return p.StopEvidence{}, engine.ErrStaleActivity
	}
	return s.Close(ctx)
}

func (s *session) Close(ctx context.Context) (p.StopEvidence, error) {
	select {
	case s.stopping <- struct{}{}:
		defer func() { <-s.stopping }()
	case <-ctx.Done():
		return s.scope.Evidence(), ctx.Err()
	}
	s.mu.Lock()
	if s.stopProof != nil {
		proof := *s.stopProof
		s.mu.Unlock()
		return proof, nil
	}
	s.closing = true
	if s.router != nil {
		s.router.cancel()
	}
	var threadID, turnID string
	if a := s.activity; a != nil && !a.terminal && !a.interrupted {
		threadID, turnID = s.info.Handle.NativeID, a.turnID
	}
	s.mu.Unlock()
	grace, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer cancel()
	if turnID != "" {
		select {
		case <-s.scope.Done():
		default:
			s.rpc.call(grace, "turn/interrupt", map[string]string{"threadId": threadID, "turnId": turnID}, nil, nil)
		}
	}
	s.rpc.stdin.Close()
	select {
	case <-s.scope.Done():
	case <-grace.Done():
	}
	proof, err := s.scope.Stop(ctx)
	if proof.ConfirmsStop() {
		s.mu.Lock()
		s.stopProof = &proof
		s.mu.Unlock()
		// Let the reader drain any terminal facts in stdout as the process exits.
		select {
		case <-s.rpc.done:
		case <-ctx.Done():
			s.rpc.stdout.Close()
		}
	}
	return proof, err
}

var _ engine.Session = (*session)(nil)
var _ engine.Interrupter = (*session)(nil)
