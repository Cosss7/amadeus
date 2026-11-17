package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/fake"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/posttool"
)

type toolReply struct {
	code   int
	result p.AgentPostResult
	output string
}

func toolCall(ctx context.Context, file, id, body string) toolReply {
	var output, diagnostics bytes.Buffer
	code := posttool.Run(ctx, []string{"--id", id, "--body", body}, func(string) string { return file }, strings.NewReader(""), &output, &diagnostics)
	var result p.AgentPostResult
	json.Unmarshal(output.Bytes(), &result)
	return toolReply{code, result, output.String()}
}

func postingRuntime(t *testing.T, config Config) (*Runtime, p.Dispatch, string) {
	t.Helper()
	r := testRuntime(t, config)
	d := testDispatch(config)
	d.Config.Model = "test/wait"
	if err := r.Handle(context.Background(), &d); err != nil {
		t.Fatal(err)
	}
	waitRecord(t, r, func(rec record) bool { return rec.Started })
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, scope := range r.postGateway.scopes {
		if scope.CommandID == d.CommandID {
			return r, d, scope.File
		}
	}
	t.Fatal("missing local tool invocation")
	return nil, p.Dispatch{}, ""
}

func waitPostOperation(t *testing.T, r *Runtime) postOperation {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		var data []byte
		if err := r.journal.db.QueryRow("select body from agent_post order by rowid limit 1").Scan(&data); err == nil {
			var operation postOperation
			if err := json.Unmarshal(data, &operation); err != nil {
				t.Fatal(err)
			}
			return operation
		}
		if time.Now().After(deadline) {
			t.Fatal("posting request was not persisted")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func assertPostPending(t *testing.T, r *Runtime, requestID string, want bool) {
	t.Helper()
	frames, err := r.journal.pending()
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, data := range frames {
		frame, err := p.Decode(data)
		if err != nil {
			t.Fatal(err)
		}
		if request, ok := frame.Message.(*p.AgentPostRequest); ok && request.RequestID == requestID {
			found = true
		}
	}
	if found != want {
		t.Fatalf("request pending=%t want=%t", found, want)
	}
}

func postDecision(request p.AgentPostRequest) p.AgentPostResult {
	return p.AgentPostResult{RequestID: request.RequestID, CommandID: request.CommandID, Execution: request.Execution, InstanceID: request.InstanceID, PostID: "post-committed"}
}

func TestPostGatewayPersistsRequestAndDecisionBeforeCompletingCLI(t *testing.T) {
	r, d, file := postingRuntime(t, testConfig(t))
	defer r.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	replies := make(chan toolReply, 1)
	go func() { replies <- toolCall(ctx, file, "operation", "progress") }()
	operation := waitPostOperation(t, r)
	if operation.Request.Execution != d.Execution || operation.Request.CommandID != d.CommandID || operation.Request.InstanceID == "" || operation.Request.Body != "progress" {
		t.Fatal(operation)
	}
	if err := r.Handle(ctx, &p.Ack{NodeID: d.Execution.NodeID, MessageID: postFrameID(operation.Request.RequestID)}); err != nil {
		t.Fatal(err)
	}
	assertPostPending(t, r, operation.Request.RequestID, true)
	decision := postDecision(operation.Request)
	if _, err := r.journal.db.Exec("create trigger reject_post_decision before update on agent_post begin select raise(abort,'injected decision failure'); end"); err != nil {
		t.Fatal(err)
	}
	if err := r.Handle(ctx, &decision); err == nil {
		t.Fatal("decision storage failure ignored")
	}
	assertPostPending(t, r, operation.Request.RequestID, true)
	select {
	case reply := <-replies:
		t.Fatal("CLI acknowledged an unsaved decision", reply)
	default:
	}
	if _, err := r.journal.db.Exec("drop trigger reject_post_decision"); err != nil {
		t.Fatal(err)
	}
	if err := r.Handle(ctx, &decision); err != nil {
		t.Fatal(err)
	}
	select {
	case reply := <-replies:
		if reply.code != 0 || reply.result.PostID != decision.PostID {
			t.Fatal(reply)
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	assertPostPending(t, r, operation.Request.RequestID, false)
	if reply := toolCall(ctx, file, "operation", "changed"); reply.code != 1 || reply.result.Failure == nil || reply.result.Failure.Code != "conflict" {
		t.Fatal(reply)
	}
	changed := decision
	changed.InstanceID = "foreign-instance"
	if r.Handle(ctx, &changed) == nil {
		t.Fatal("foreign activity response accepted")
	}
	changed = decision
	changed.PostID = "different-post"
	if r.Handle(ctx, &changed) == nil {
		t.Fatal("stored decision overwritten")
	}
}

func TestEndedScopeOnlyReplaysItsExistingOperations(t *testing.T) {
	r, _, file := postingRuntime(t, testConfig(t))
	defer r.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	replies := make(chan toolReply, 1)
	go func() { replies <- toolCall(ctx, file, "rejected", "") }()
	operation := waitPostOperation(t, r)
	decision := postDecision(operation.Request)
	decision.PostID = ""
	decision.Failure = &p.Failure{Code: "invalid_argument", Message: "empty body"}
	if err := r.Handle(ctx, &decision); err != nil {
		t.Fatal(err)
	}
	if reply := <-replies; reply.code != 1 || reply.result.Failure.Code != "invalid_argument" {
		t.Fatal(reply)
	}
	r.mu.Lock()
	session := r.sessions["session"]
	r.mu.Unlock()
	if err := session.(interface{ Complete(string, string) error }).Complete("activity", "final"); err != nil {
		t.Fatal(err)
	}
	waitRecord(t, r, func(rec record) bool { return rec.Result != nil })
	if reply := toolCall(ctx, file, "rejected", ""); reply.code != 1 || reply.result.Failure.Code != "invalid_argument" {
		t.Fatal("old rejection not replayed", reply)
	}
	if reply := toolCall(ctx, file, "new-operation", "new post"); reply.code != 1 || reply.result.Failure.Code != "activity_inactive" {
		t.Fatal("ended scope published", reply)
	}
	var count int
	r.journal.db.QueryRow("select count(*) from agent_post").Scan(&count)
	if count != 1 {
		t.Fatal("ended scope created an operation", count)
	}
}

func TestPostRequestSurvivesNodeRestartWithoutReopeningScope(t *testing.T) {
	config := testConfig(t)
	r, _, file := postingRuntime(t, config)
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	reply := toolCall(ctx, file, "kept-operation", "before restart")
	cancel()
	if reply.code != 2 || reply.result.Failure.Code != "result_unknown" {
		t.Fatal(reply)
	}
	operation := waitPostOperation(t, r)
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	restarted := testRuntime(t, config)
	defer restarted.Close()
	if len(restarted.postGateway.scopes) != 0 {
		t.Fatal("node restart recreated a posting scope")
	}
	assertPostPending(t, restarted, operation.Request.RequestID, true)
	decision := postDecision(operation.Request)
	if err := restarted.Handle(context.Background(), &decision); err != nil {
		t.Fatal(err)
	}
	saved, exists, err := restarted.journal.getAgentPost(operation.Request.RequestID)
	if err != nil || !exists || saved.Result == nil || saved.Result.PostID != decision.PostID {
		t.Fatal(saved, err)
	}
	assertPostPending(t, restarted, operation.Request.RequestID, false)
}

func TestCachedActivityReceivesNewToolScopeWithoutRevivingOldScope(t *testing.T) {
	r, d, oldFile := postingRuntime(t, testConfig(t))
	defer r.Close()
	started := waitRecord(t, r, func(rec record) bool { return rec.Started })
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	if err := r.Handle(ctx, &p.Cancel{CommandID: "cancel", Execution: d.Execution, InstanceID: started.Receipt.InstanceID, Reason: "end first activity"}); err != nil {
		t.Fatal(err)
	}
	waitRecord(t, r, func(rec record) bool { return rec.Result != nil })
	waitCommand(t, r, "cancel", func(rec record) bool { return rec.Receipt.Admission == p.Accepted })
	next := p.Input{CommandID: "next", Execution: d.Execution, InstanceID: started.Receipt.InstanceID, Text: "next activity"}
	next.Execution.RunID = "next-run"
	next.Execution.ActivityID = "next-activity"
	if err := r.Handle(ctx, &next); err != nil {
		t.Fatal(err)
	}
	current := waitCommand(t, r, "next", func(rec record) bool { return rec.Started })
	if current.Receipt.InstanceID != started.Receipt.InstanceID {
		t.Fatal("cache was not reused", current)
	}
	var newFile string
	r.mu.Lock()
	for _, scope := range r.postGateway.scopes {
		if scope.CommandID == "next" {
			newFile = scope.File
		}
	}
	r.mu.Unlock()
	if newFile == "" || newFile == oldFile {
		t.Fatal("activity reused old invocation file")
	}
	if reply := toolCall(ctx, oldFile, "late-first-operation", "old actor"); reply.code != 1 || reply.result.Failure.Code != "activity_inactive" {
		t.Fatal("old scope became current", reply)
	}
	replies := make(chan toolReply, 1)
	go func() { replies <- toolCall(ctx, newFile, "new-operation", "current actor") }()
	operation := waitPostOperation(t, r)
	if operation.Request.Execution != next.Execution || operation.Request.InstanceID != next.InstanceID {
		t.Fatal("current tool identity is stale", operation)
	}
	decision := postDecision(operation.Request)
	if err := r.Handle(ctx, &decision); err != nil {
		t.Fatal(err)
	}
	if reply := <-replies; reply.code != 0 || reply.result.PostID != decision.PostID {
		t.Fatal(reply)
	}
}

type noRefreshDriver struct {
	*fake.Driver
	closes atomic.Int32
}
type noRefreshSession struct {
	*fake.Session
	closes *atomic.Int32
}

func (d *noRefreshDriver) Create(ctx context.Context, options engine.OpenOptions) (engine.Session, error) {
	s, err := d.Driver.Create(ctx, options)
	if err != nil {
		return nil, err
	}
	return &noRefreshSession{s.(*fake.Session), &d.closes}, nil
}
func (s *noRefreshSession) Info() engine.SessionInfo {
	info := s.Session.Info()
	info.Capabilities.Resume = false
	return info
}
func (s *noRefreshSession) Close(ctx context.Context) (p.StopEvidence, error) {
	s.closes.Add(1)
	return s.Session.Close(ctx)
}

func TestUnrefreshableNonresumableCacheIsPreservedWhenNewToolIdentityCannotBeInstalled(t *testing.T) {
	config := testConfig(t)
	driver := &noRefreshDriver{Driver: fake.New()}
	registry := &engine.Registry{}
	if err := registry.Register(driver); err != nil {
		t.Fatal(err)
	}
	r, err := New(config, registry, []p.EngineRegistration{{ID: "fake", Available: true, Capabilities: driver.Definition().Capabilities}})
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	d := testDispatch(config)
	ctx := context.Background()
	if err := r.Handle(ctx, &d); err != nil {
		t.Fatal(err)
	}
	started := waitRecord(t, r, func(rec record) bool { return rec.Started })
	if err := r.Handle(ctx, &p.Cancel{CommandID: "cancel", Execution: d.Execution, InstanceID: started.Receipt.InstanceID, Reason: "end first activity"}); err != nil {
		t.Fatal(err)
	}
	waitCommand(t, r, "cancel", func(rec record) bool { return rec.Receipt.Admission == p.Accepted })
	next := p.Input{CommandID: "next", Execution: d.Execution, InstanceID: started.Receipt.InstanceID, Text: "next activity"}
	next.Execution.RunID = "next-run"
	next.Execution.ActivityID = "next-activity"
	if err := r.Handle(ctx, &next); err != nil {
		t.Fatal(err)
	}
	rejected := waitCommand(t, r, "next", func(rec record) bool { return rec.Receipt.Admission == p.Rejected })
	if rejected.Receipt.Failure.Code != "tool_environment" || driver.closes.Load() != 0 || len(driver.History(started.Handle.NativeID)) != 1 {
		t.Fatal("unsafe cache replacement", rejected, driver.closes.Load())
	}
	r.mu.Lock()
	cached := r.sessions[d.Execution.SessionID]
	r.mu.Unlock()
	if cached == nil || cached.Info().InstanceID != started.Receipt.InstanceID {
		t.Fatal("original instance was destroyed")
	}
}
