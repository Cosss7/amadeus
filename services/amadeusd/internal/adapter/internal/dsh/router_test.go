package dsh

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	backend "github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/driver"
)

func TestRouterRegistrationUsesDedicatedProfile(t *testing.T) {
	driver := &Driver{
		Options: Options{Profile: "sdk"},
		catalogs: map[string]modelCatalog{
			"sdk": {DefaultModel: "shared-model", Models: []backend.Model{{ID: "shared-model", ReasoningEfforts: []string{"high"}}}},
		},
		routerCatalog: modelCatalog{DefaultModel: "shared-model", Models: []backend.Model{{ID: "shared-model", ReasoningEfforts: []string{"low"}}}},
	}
	choices := driver.RouterRegistrationChoices()
	if len(choices.Profiles) != 0 || choices.DefaultProfile != "" || len(choices.ModelsByProfile) != 0 ||
		choices.DefaultModel != "shared-model" || !choices.SupportsReasoningEffort || len(choices.Models) != 1 ||
		choices.Models[0].ID != "shared-model" || !slices.Equal(choices.Models[0].ReasoningEfforts, []string{"low"}) {
		t.Fatalf("unexpected Router choices: %+v", choices)
	}
	options := p.EngineOptions{ReasoningEffort: "low"}
	if err := driver.ValidateRouterRegistration("", options); err != nil {
		t.Fatalf("cannot set Router effort for default model: %v", err)
	}
	options.ReasoningEffort = "high"
	if err := driver.ValidateRouterRegistration("", options); err == nil {
		t.Fatal("Router registration accepted effort from Worker model catalog")
	}
	options.Profile = "sdk"
	if err := driver.ValidateRegistration("", options); err != nil {
		t.Fatalf("cannot set Worker profile and effort: %v", err)
	}
	if err := driver.ValidateRouterRegistration("custom-model", options); err == nil || !strings.Contains(err.Error(), "profile") {
		t.Fatalf("Router registration did not reject Worker profile: %v", err)
	}
}

func TestRouterRequiresThreadToolEndpoint(t *testing.T) {
	dir := t.TempDir()
	driver := &Driver{Options: Options{Command: []string{os.Args[0]}, Home: dir}}
	_, err := driver.Create(context.Background(), backend.OpenOptions{SessionID: "router", Config: p.SessionConfig{EngineID: "dsh", Cwd: dir, Role: "router"}})
	if err == nil || !strings.Contains(err.Error(), "activity-scoped Thread tool endpoint") {
		t.Fatalf("expected the router launch to reject missing tool credentials, got %v", err)
	}
}

// A real installed dsh runtime can exercise this composition against an offline
// model endpoint. The optional path may be an executable or JavaScript entry point.
func TestRouterDSHOffline(t *testing.T) {
	bin := os.Getenv("AMADEUS_DSH_OFFLINE_BIN")
	if bin == "" {
		t.Skip("set AMADEUS_DSH_OFFLINE_BIN to validate the installed dsh runtime offline")
	}
	const model = "deepseek-v5"
	var mu sync.Mutex
	var requests []map[string]json.RawMessage
	var credentials []string
	type toolCall struct {
		Action      string          `json:"action"`
		ThreadID    string          `json:"threadId"`
		OperationID string          `json:"operationId"`
		Params      json.RawMessage `json:"params"`
	}
	var actions []toolCall
	toolCalls := map[int]struct{ name, input string }{
		1: {name: "read_thread", input: `{"threadId":"thread-1","afterSequence":12}`},
		2: {name: "prepare_worker_context", input: `{}`},
		4: {name: "publish_post", input: `{"threadId":"thread-1","body":"Please review the plan","mention":{"kind":"registered_agent","id":"agent-1"},"workerContext":{"posts":[{"postId":"post-1","revision":2}],"note":"Review the revised example"}}`},
		5: {name: "edit_post", input: `{"threadId":"thread-1","postId":"post-1","body":"Please review the revised plan"}`},
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.URL.Path == "/thread-tool":
			var action toolCall
			if err := json.NewDecoder(r.Body).Decode(&action); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			actions = append(actions, action)
			credentials = append(credentials, r.Header.Get("Authorization"))
			switch action.Action {
			case "read_thread":
				json.NewEncoder(w).Encode(map[string]string{"body": "offline discussion"})
			case "prepare_worker_context":
				json.NewEncoder(w).Encode(map[string]bool{"prepared": true})
			case "publish_post":
				json.NewEncoder(w).Encode(map[string]string{"id": "post-1", "body": "Please review the plan"})
			case "edit_post":
				json.NewEncoder(w).Encode(map[string]string{"id": "post-1", "body": "offline edited Post"})
			default:
				http.NotFound(w, r)
			}
		case strings.HasSuffix(r.URL.Path, "/messages"):
			if r.Header.Get("x-api-key") != "offline-model-fixture" {
				t.Error("dsh did not authenticate with its managed credential store")
			}
			var input map[string]json.RawMessage
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			requests = append(requests, input)
			w.Header().Set("Content-Type", "text/event-stream")
			writeEvent := func(kind, body string) {
				fmt.Fprintf(w, "event: %s\ndata: {\"type\":%q,%s}\n\n", kind, kind, body)
			}
			writeEvent("message_start", `"message":{"id":"msg_offline","model":"`+model+`","usage":{"input_tokens":2,"output_tokens":0}}`)
			stop := "end_turn"
			if tool, ok := toolCalls[len(requests)]; ok {
				stop = "tool_use"
				writeEvent("content_block_start", fmt.Sprintf(`"index":0,"content_block":{"type":"tool_use","id":"call_%d","name":%q,"input":{}}`, len(requests), tool.name))
				writeEvent("content_block_delta", fmt.Sprintf(`"index":0,"delta":{"type":"input_json_delta","partial_json":%q}`, tool.input))
			} else {
				writeEvent("content_block_start", `"index":0,"content_block":{"type":"text","text":""}`)
				writeEvent("content_block_delta", `"index":0,"delta":{"type":"text_delta","text":"offline final reply"}`)
			}
			writeEvent("content_block_stop", `"index":0`)
			writeEvent("message_delta", fmt.Sprintf(`"delta":{"stop_reason":%q},"usage":{"output_tokens":2}`, stop))
			fmt.Fprint(w, "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	t.Setenv("DEEPSEEK_BASE_URL", server.URL+"/anthropic")
	t.Setenv("DEEPSEEK_API_KEY", "")
	if err := os.Unsetenv("DEEPSEEK_API_KEY"); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	cwd := t.TempDir()
	credentialFile := filepath.Join(dir, ".credentials.yaml")
	storedCredential := "version: 1\nrefs:\n  DEEPSEEK_API_KEY: offline-model-fixture\n"
	if err := os.WriteFile(credentialFile, []byte(storedCredential), 0600); err != nil {
		t.Fatal(err)
	}
	command := []string{bin}
	switch filepath.Ext(bin) {
	case ".js", ".mjs", ".cjs":
		command = []string{"node", bin}
	}
	driver := &Driver{Options: Options{Command: command, Home: dir, Provider: "deepseek-official", Profile: "ignored-worker-profile"}}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	catalog, err := driver.discoverProfile(ctx, routerProfileName, true)
	if err != nil || !slices.ContainsFunc(catalog.Models, func(entry backend.Model) bool {
		return entry.ID == "deepseek-flash" && len(entry.ReasoningEfforts) > 0
	}) {
		t.Fatalf("managed credential did not make the native model catalog available: %+v, %v", catalog, err)
	}
	t.Cleanup(func() {
		if data, err := os.ReadFile(credentialFile); err != nil || string(data) != storedCredential {
			t.Errorf("Router changed the original dsh credential store: %v", err)
		}
	})
	var handle *p.SessionHandle
	for _, turn := range []string{"first", "second"} {
		invocation := filepath.Join(dir, turn+".json")
		if err := os.WriteFile(invocation, []byte(fmt.Sprintf(`{"credential":%q}`, turn)), 0600); err != nil {
			t.Fatal(err)
		}
		options := backend.OpenOptions{
			SessionID:       "router-session",
			Config:          p.SessionConfig{EngineID: "dsh", Cwd: cwd, Role: "router", Model: model},
			ToolEnvironment: map[string]string{"AMADEUS_THREAD_TOOL_ENDPOINT": server.URL + "/thread-tool", "AMADEUS_INVOCATION_FILE": invocation},
		}
		var session backend.Session
		var err error
		if handle == nil {
			session, err = driver.Create(ctx, options)
		} else {
			session, err = driver.Resume(ctx, *handle, options)
		}
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			cleanup, release := context.WithTimeout(context.Background(), 3*time.Second)
			defer release()
			session.Close(cleanup)
		})
		input := p.Input{CommandID: turn, Execution: p.Execution{ProjectID: "project", RunID: turn, AgentID: "christina", SessionID: options.SessionID, ActivityID: turn}, InstanceID: session.Info().InstanceID, Text: "offline trigger " + turn}
		receipt, err := session.Submit(ctx, input)
		if err != nil || receipt.Admission != p.Accepted {
			t.Fatal(receipt, err)
		}
		var terminal *p.Result
		for terminal == nil {
			select {
			case update, ok := <-session.Updates():
				if !ok {
					t.Fatal("dsh closed before returning a result")
				}
				terminal = update.Result
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
		}
		if terminal.State != p.Completed || terminal.Output != "offline final reply" || terminal.Handle == nil {
			t.Fatalf("unexpected terminal result: %+v", terminal)
		}
		handle = terminal.Handle
		if _, err := session.Close(ctx); err != nil {
			t.Fatal(err)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if len(requests) != 6 || !slices.Equal(credentials, []string{"Bearer first", "Bearer first", "Bearer second", "Bearer second"}) {
		t.Fatalf("want six model requests and both activities to call the tool, got %d model requests and %d tool calls", len(requests), len(credentials))
	}
	read, prepare, publish, edit := actions[0], actions[1], actions[2], actions[3]
	if read.Action != "read_thread" || read.ThreadID != "thread-1" || read.OperationID != "" ||
		string(read.Params) != `{"afterSequence":12}` {
		t.Fatalf("unexpected read request: %s %s %s %s", read.Action, read.ThreadID, read.OperationID, read.Params)
	}
	if prepare.Action != "prepare_worker_context" || prepare.ThreadID != "" || prepare.OperationID != "call_2" || string(prepare.Params) != `{}` {
		t.Fatalf("unexpected context preparation: %+v", prepare)
	}
	if publish.Action != "publish_post" || publish.ThreadID != "thread-1" || publish.OperationID != "call_4" ||
		string(publish.Params) != `{"body":"Please review the plan","mention":{"kind":"registered_agent","id":"agent-1"},"workerContext":{"posts":[{"postId":"post-1","revision":2}],"note":"Review the revised example"}}` {
		t.Fatalf("unexpected publication request: %s %s %s %s", publish.Action, publish.ThreadID, publish.OperationID, publish.Params)
	}
	if edit.Action != "edit_post" || edit.ThreadID != "thread-1" || edit.OperationID != "call_5" ||
		string(edit.Params) != `{"postId":"post-1","body":"Please review the revised plan"}` {
		t.Fatalf("unexpected edit request: %s %s %s %s", edit.Action, edit.ThreadID, edit.OperationID, edit.Params)
	}
	wantTools := []string{"close_thread", "create_thread", "edit_post", "list_threads", "prepare_worker_context", "publish_post", "read_thread", "reopen_thread", "update_thread"}
	wantEditArgs := []string{"threadId", "postId", "body"}
	for _, input := range requests {
		var tools []struct {
			Name        string `json:"name"`
			InputSchema struct {
				Required   []string                   `json:"required"`
				Properties map[string]json.RawMessage `json:"properties"`
			} `json:"input_schema"`
		}
		if err := json.Unmarshal(input["tools"], &tools); err != nil {
			t.Fatal(err)
		}
		names := make([]string, 0, len(tools))
		for _, tool := range tools {
			names = append(names, tool.Name)
			if tool.Name == "edit_post" && !slices.Equal(tool.InputSchema.Required, wantEditArgs) {
				t.Fatalf("unexpected required edit arguments: %v", tool.InputSchema.Required)
			}
			if tool.Name == "prepare_worker_context" && (len(tool.InputSchema.Required) != 0 || len(tool.InputSchema.Properties) != 2 || tool.InputSchema.Properties["posts"] == nil || tool.InputSchema.Properties["note"] == nil) {
				t.Fatalf("unexpected context preparation schema: %+v", tool.InputSchema)
			}
			if (tool.Name == "create_thread" || tool.Name == "publish_post") && tool.InputSchema.Properties["workerContext"] == nil {
				t.Fatalf("%s should accept workerContext selection", tool.Name)
			}
		}
		slices.Sort(names)
		if !slices.Equal(names, wantTools) {
			t.Fatalf("unexpected model tools: %v", names)
		}
	}
	if !strings.Contains(string(requests[3]["messages"]), "offline trigger first") || !strings.Contains(string(requests[1]["messages"]), "offline discussion") {
		t.Fatal("model inputs did not retain the first turn and receive the Thread tool response")
	}
	if !strings.Contains(string(requests[5]["messages"]), "offline edited Post") {
		t.Fatal("model input did not receive the latest Post after editing")
	}
}
