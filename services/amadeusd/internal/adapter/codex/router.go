package codex

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

type routerTools struct {
	ctx    context.Context
	cancel context.CancelFunc
	invoke func(context.Context, p.ThreadToolInput) (any, error)
}

type dynamicTool struct {
	Type        string         `json:"type"`
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
	scoped      bool
	writes      bool
}

var routerToolDefinitions = []dynamicTool{
	threadTool("list_threads", "List Threads and registered Worker Agents in the current project.", false, false, nil),
	threadTool("read_thread", "Read posts and their revisions and find existing Workers in a Thread. Use nextAfterSequence from the result to read the next page.", true, false,
		map[string]any{"afterSequence": map[string]any{"type": "integer", "minimum": 0}}),
	threadTool("prepare_worker_context", "During preparation for a new Worker, submit relevant posts and a brief note. Use an empty object for no additions. The triggering Post is already included.", false, true,
		workerContextProperties()),
	threadTool("create_thread", "Create a Thread with its first Post. A registered Agent mention assigns a new Worker.", false, true,
		map[string]any{"title": nonemptyText(), "body": nonemptyText(), "tags": threadTags(), "mention": mentionSchema("registered_agent"), "workerContext": objectSchema(workerContextProperties())}, "title", "body"),
	threadTool("update_thread", "Change a Thread's title or replace its tags. Include at least one change.", true, true,
		map[string]any{"title": nonemptyText(), "tags": threadTags()}),
	threadTool("publish_post", "Publish a Post. A registered Agent mention assigns a new Worker. An existing Thread Agent mention continues its session in the target Thread.", true, true,
		map[string]any{"body": nonemptyText(), "mention": mentionSchema("registered_agent", "thread_agent"), "workerContext": objectSchema(workerContextProperties())}, "body"),
	threadTool("edit_post", "Edit the body of a published Post. Its original author, history and mentions are preserved.", true, true,
		map[string]any{"postId": nonemptyText(), "body": nonemptyText()}, "postId", "body"),
	threadTool("close_thread", "Close a Thread. To close the Thread that triggered this turn, pass your final reply as finalBody.", true, true,
		map[string]any{"finalBody": nonemptyText()}),
	threadTool("reopen_thread", "Reopen a Thread so it can receive Posts again.", true, true, nil),
}

func threadTool(name, description string, scoped, writes bool, properties map[string]any, required ...string) dynamicTool {
	if properties == nil {
		properties = map[string]any{}
	}
	if scoped {
		properties["threadId"] = nonemptyText()
		required = append(required, "threadId")
	}
	return dynamicTool{
		Type: "function", Name: name, Description: description, InputSchema: objectSchema(properties, required...),
		scoped: scoped, writes: writes,
	}
}

func objectSchema(properties map[string]any, required ...string) map[string]any {
	schema := map[string]any{"type": "object", "properties": properties, "additionalProperties": false}
	if len(required) > 0 {
		schema["required"] = required
	}
	return schema
}

func nonemptyText() map[string]any {
	return map[string]any{"type": "string", "minLength": 1}
}

func threadTags() map[string]any {
	return map[string]any{"type": "array", "items": nonemptyText()}
}

func mentionSchema(kinds ...string) map[string]any {
	return objectSchema(map[string]any{"kind": map[string]any{"type": "string", "enum": kinds}, "id": nonemptyText()}, "kind", "id")
}

func workerContextProperties() map[string]any {
	post := objectSchema(map[string]any{"postId": nonemptyText(), "revision": map[string]any{"type": "integer", "minimum": 1}}, "postId", "revision")
	return map[string]any{
		"posts": map[string]any{"type": "array", "items": post, "description": "Post IDs and revisions returned by read_thread."},
		"note":  nonemptyText(),
	}
}

func (s *session) routerCodexConfig(ctx context.Context) (map[string]any, error) {
	var response struct {
		Config *struct {
			MCPServers map[string]json.RawMessage `json:"mcp_servers"`
		} `json:"config"`
	}
	if _, err := s.rpc.call(ctx, "config/read", map[string]string{"cwd": s.cwd}, &response, nil); err != nil {
		return nil, err
	}
	if response.Config == nil || response.Config.MCPServers == nil {
		return nil, errors.New("Codex config/read did not report the MCP servers configuration")
	}
	// App Server merges config overrides recursively. Disable each inherited server
	// so a user's MCP configuration is preserved for their other Codex sessions.
	servers := make(map[string]map[string]bool, len(response.Config.MCPServers))
	for name := range response.Config.MCPServers {
		servers[name] = map[string]bool{"enabled": false}
	}
	return map[string]any{
		"mcp_servers": servers, "web_search": "disabled", "agents.enabled": false,
		"features.shell_tool": false, "features.shell_snapshot": false,
		"features.apps": false, "features.plugins": false, "features.view_image": false,
		"features.browser_use": false, "features.computer_use": false, "features.apply_patch_freeform": false,
		"features.hooks": false, "features.multi_agent": false, "features.multi_agent_v2": false,
		"features.request_permissions_tool": false,
		"features.memories":                 false, "features.goals": false, "features.code_mode.enabled": false,
	}, nil
}

type toolCallResult struct {
	Success      bool          `json:"success"`
	ContentItems []toolContent `json:"contentItems"`
}

type toolContent struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type dynamicToolCall struct {
	ThreadID  string          `json:"threadId"`
	TurnID    string          `json:"turnId"`
	CallID    string          `json:"callId"`
	Tool      string          `json:"tool"`
	Namespace string          `json:"namespace"`
	Arguments json.RawMessage `json:"arguments"`
}

func (s *session) handleToolCall(params json.RawMessage) (toolCallResult, bool) {
	if s.router == nil {
		return toolCallResult{}, false
	}
	var call dynamicToolCall
	if err := json.Unmarshal(params, &call); err != nil || !bytes.HasPrefix(bytes.TrimSpace(call.Arguments), []byte("{")) {
		return toolFailure("invalid_argument", "Thread tool arguments must be an object"), true
	}
	if !s.activeToolCall(call) {
		return toolFailure("activity_inactive", "the tool call does not belong to the current Codex turn"), true
	}
	for _, definition := range routerToolDefinitions {
		if call.Tool == definition.Name && call.Namespace == "" {
			return s.router.call(definition, call), true
		}
	}
	return toolFailure("invalid_argument", "unsupported Christina tool"), true
}

func (s *session) activeToolCall(call dynamicToolCall) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	a := s.activity
	return a != nil && !s.closing && !a.terminal && !a.interrupted && s.info.Handle != nil &&
		call.ThreadID == s.info.Handle.NativeID && a.turnID != "" && call.TurnID == a.turnID
}

func (r *routerTools) call(definition dynamicTool, call dynamicToolCall) toolCallResult {
	input, err := p.DecodeThreadToolArguments(definition.Name, call.Arguments, definition.scoped)
	if err != nil {
		var failure *p.ThreadToolError
		if errors.As(err, &failure) {
			return toolFailure(failure.Code, failure.Message)
		}
		return toolFailure("invalid_argument", "invalid Thread tool arguments")
	}
	if definition.scoped && strings.TrimSpace(input.ThreadID) == "" {
		return toolFailure("invalid_argument", "a Thread ID is required")
	}
	if definition.writes {
		input.OperationID = strings.TrimSpace(call.CallID)
		if input.OperationID == "" {
			return toolFailure("invalid_argument", "a tool call ID is required")
		}
	}
	ctx, cancel := context.WithTimeout(r.ctx, 20*time.Second)
	defer cancel()
	result, err := r.invoke(ctx, input)
	if err != nil {
		var failure *p.ThreadToolError
		if errors.As(err, &failure) {
			return toolFailure(failure.Code, failure.Message)
		}
		return toolFailure("unavailable", "the Thread tool result is unavailable")
	}
	data, err := json.Marshal(result)
	if err != nil {
		return toolFailure("unavailable", "the Thread tool result could not be encoded")
	}
	return toolCallResult{Success: true, ContentItems: []toolContent{{Type: "inputText", Text: string(data)}}}
}

func toolFailure(code, message string) toolCallResult {
	data, _ := json.Marshal(struct {
		Failure p.Failure `json:"failure"`
	}{Failure: p.Failure{Code: code, Message: message}})
	return toolCallResult{ContentItems: []toolContent{{Type: "inputText", Text: string(data)}}}
}
