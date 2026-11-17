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
