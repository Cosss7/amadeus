package executor

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/posttool"
)

func TestThreadToolUsesCurrentActivityIdentity(t *testing.T) {
	r, dispatch, file := postingRuntime(t, testConfig(t))
	defer r.Close()
	started := waitRecord(t, r, func(rec record) bool { return rec.Started })
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	calls := make(chan p.ThreadToolRequest, 1)
	r.SetThreadToolHandler(func(_ context.Context, request p.ThreadToolRequest) (any, error) {
		if invalid, ok := request.Input.Operation.(*p.InvalidThreadToolOperation); ok {
			return nil, invalid.Failure
		}
		calls <- request
		return map[string]string{"id": request.Input.ThreadID}, nil
	})
	getenv := func(name string) string {
		return map[string]string{"AMADEUS_INVOCATION_FILE": file, "AMADEUS_THREAD_TOOL_ENDPOINT": r.postGateway.threadToolEndpoint}[name]
	}
	var output, diagnostics bytes.Buffer
	args := []string{"--thread-id", "another-thread", "--after-sequence", "42"}
	if code := posttool.RunReadThread(ctx, args, getenv, &output, &diagnostics); code != 0 {
		t.Fatal(code, output.String(), diagnostics.String())
	}
	var result map[string]string
	if err := json.Unmarshal(output.Bytes(), &result); err != nil || result["id"] != "another-thread" {
		t.Fatal(output.String(), err)
	}
	select {
	case request := <-calls:
		read, ok := request.Input.Operation.(*p.ReadThread)
		if request.Execution != dispatch.Execution || request.CommandID != dispatch.CommandID || request.InstanceID != started.Receipt.InstanceID || request.Input.ThreadID != "another-thread" || !ok || read.AfterSequence != 42 {
			t.Fatalf("wrong thread tool request: %+v", request)
		}
	default:
		t.Fatal("thread tool did not call the handler")
	}
	var invocation posttool.Invocation
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &invocation); err != nil {
		t.Fatal(err)
	}
	assertRejection := func(credential, body string, wantStatus int, wantCode string) {
		t.Helper()
		request, err := http.NewRequestWithContext(ctx, http.MethodPost, r.postGateway.threadToolEndpoint, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("Authorization", "Bearer "+credential)
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		var result struct {
			Failure p.Failure `json:"failure"`
		}
		if err := json.NewDecoder(response.Body).Decode(&result); err != nil || response.StatusCode != wantStatus || result.Failure.Code != wantCode {
			t.Fatal(response.StatusCode, result, err)
		}
		select {
		case request := <-calls:
			t.Fatal("rejected request reached handler", request)
		default:
		}
	}
	assertRejection("invalid", `{"action":"read_thread","threadId":"another-thread"}`, http.StatusForbidden, "invocation_unavailable")
	assertRejection(invocation.Credential, `{"action":"read_thread","threadId":"another-thread","execution":{"agentId":"other"}}`, http.StatusBadRequest, "invalid_argument")
	assertRejection(invocation.Credential, `{"action":"read_thread","threadId":"another-thread"} {}`, http.StatusBadRequest, "invalid_argument")
	assertRejection(invocation.Credential, `{"action":"read_thread","threadId":"another-thread","params":{"title":"unexpected"}}`, http.StatusBadRequest, "invalid_argument")
	assertRejection(invocation.Credential, `{"action":"read_thread","threadId":"another-thread","params":null}`, http.StatusBadRequest, "invalid_argument")
	r.mu.Lock()
	session := r.sessions[dispatch.Execution.SessionID]
	r.mu.Unlock()
	if err := session.Session.(interface{ Complete(string, string) error }).Complete(dispatch.Execution.ActivityID, "final"); err != nil {
		t.Fatal(err)
	}
	waitRecord(t, r, func(rec record) bool { return rec.Result != nil })
	assertRejection(invocation.Credential, `{"action":"read_thread","threadId":"another-thread"}`, http.StatusConflict, "activity_inactive")
	assertRejection(invocation.Credential, `{"action":"read_thread","threadId":"another-thread","params":null}`, http.StatusConflict, "activity_inactive")
}
