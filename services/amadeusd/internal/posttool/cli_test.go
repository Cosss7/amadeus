package posttool

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func TestPostingCLIReturnsDecisionAndReadsBodyFromStdin(t *testing.T) {
	for _, rejected := range []bool{false, true} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != "Bearer scoped" {
				t.Error("missing scoped authorization")
			}
			var input Input
			if json.NewDecoder(r.Body).Decode(&input) != nil || input.ID != "same-operation" || input.Body != "line one\nline two" {
				t.Error("CLI changed the operation or body", input)
			}
			result := p.AgentPostResult{RequestID: "request", CommandID: "command", Execution: p.Execution{ProjectID: "p", RunID: "r", AgentID: "a", NodeID: "n", SessionID: "s", ActivityID: "t"}, InstanceID: "i", PostID: "post"}
			if rejected {
				result.PostID = ""
				result.Failure = &p.Failure{Code: "invalid_argument", Message: "unknown mention"}
			}
			json.NewEncoder(w).Encode(result)
		}))
		file := filepath.Join(t.TempDir(), "invocation.json")
		data, _ := json.Marshal(Invocation{Endpoint: server.URL, Credential: "scoped"})
		os.WriteFile(file, data, 0600)
		var output, diagnostics bytes.Buffer
		code := Run(context.Background(), []string{"--id", "same-operation", "--body", "-"}, func(string) string { return file }, strings.NewReader("line one\nline two"), &output, &diagnostics)
		var result p.AgentPostResult
		if json.Unmarshal(output.Bytes(), &result) != nil || rejected && (code != 1 || result.Failure == nil) || !rejected && (code != 0 || result.PostID != "post") {
			t.Fatal(code, output.String(), diagnostics.String())
		}
		server.Close()
	}
}

func TestPostingCLITransportLossIsUnknown(t *testing.T) {
	file := filepath.Join(t.TempDir(), "invocation.json")
	data, _ := json.Marshal(Invocation{Endpoint: "http://127.0.0.1:1/post", Credential: "scoped"})
	os.WriteFile(file, data, 0600)
	var output, diagnostics bytes.Buffer
	code := Run(context.Background(), []string{"--id", "keep-this-id", "--body", "body"}, func(string) string { return file }, strings.NewReader(""), &output, &diagnostics)
	if code != 2 || !strings.Contains(output.String(), `"result_unknown"`) || strings.Contains(output.String(), "scoped") {
		t.Fatal(code, output.String())
	}
}

func TestReadThreadCLIUsesCursorAndAcceptsLargePage(t *testing.T) {
	body := strings.Repeat("x", 3<<20)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input p.ThreadToolInput
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
			t.Error(err)
		}
		if input.Action != "read_thread" || input.ThreadID != "thread-1" || string(input.Params) != `{"afterSequence":42}` {
			t.Errorf("unexpected thread tool request: %+v (%s)", input, input.Params)
		}
		json.NewEncoder(w).Encode(map[string]string{"body": body})
	}))
	defer server.Close()
	file := filepath.Join(t.TempDir(), "invocation.json")
	data, _ := json.Marshal(Invocation{Endpoint: server.URL, Credential: "scoped"})
	if err := os.WriteFile(file, data, 0600); err != nil {
		t.Fatal(err)
	}
	getenv := func(name string) string {
		return map[string]string{"AMADEUS_INVOCATION_FILE": file, "AMADEUS_THREAD_TOOL_ENDPOINT": server.URL}[name]
	}
	var output, diagnostics bytes.Buffer
	code := RunReadThread(t.Context(), []string{"--thread-id", "thread-1", "--after-sequence", "42"}, getenv, &output, &diagnostics)
	var result map[string]string
	if err := json.Unmarshal(output.Bytes(), &result); err != nil || code != 0 || result["body"] != body {
		t.Fatalf("read-thread exited %d, returned %d bytes, stderr %q, JSON error %v", code, len(result["body"]), diagnostics.String(), err)
	}
	output.Reset()
	code = RunReadThread(t.Context(), []string{"--thread-id", "thread-1", "--after-sequence", "-1"}, getenv, &output, &diagnostics)
	if code != 1 || !strings.Contains(output.String(), `"invalid_argument"`) {
		t.Fatal(code, output.String())
	}
}
