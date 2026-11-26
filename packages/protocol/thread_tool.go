package protocol

import "encoding/json"

// ThreadToolInput is the part of a collaboration request supplied by the tool caller.
type ThreadToolInput struct {
	Action      string          `json:"action"`
	ThreadID    string          `json:"threadId,omitempty"`
	OperationID string          `json:"operationId,omitempty"`
	Params      json.RawMessage `json:"params,omitempty"`
}

// ThreadToolRequest carries the tool input and the execution identity verified by the executor.
type ThreadToolRequest struct {
	Execution   Execution
	CommandID   string
	InstanceID  string
	Action      string
	ThreadID    string
	OperationID string
	Params      json.RawMessage
}

type ThreadToolError struct {
	Code    string
	Message string
}

func (e *ThreadToolError) Error() string { return e.Message }
