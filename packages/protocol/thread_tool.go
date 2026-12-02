package protocol

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/json/jsontext"
	"errors"
	"io"
)

// ThreadToolInput is the part of a collaboration request supplied by the tool caller.
type ThreadToolInput struct {
	ThreadID     string
	OperationID  string
	Operation    ThreadToolOperation
	paramsDigest string
}

// ThreadToolRequest carries the tool input and the execution identity verified by the executor.
type ThreadToolRequest struct {
	Execution  Execution
	CommandID  string
	InstanceID string
	Input      ThreadToolInput
}

type ThreadToolOperation interface {
	threadToolAction() string
}

type ReadThread struct {
	AfterSequence int64 `json:"afterSequence,omitempty"`
}

type ListThreads struct{}

type PrepareWorkerContext struct {
	WorkerContextSelection
}

type CreateThread struct {
	Title string   `json:"title"`
	Tags  []string `json:"tags"`
	PublishPost
}

type UpdateThread struct {
	Title *string   `json:"title,omitempty"`
	Tags  *[]string `json:"tags,omitempty"`
}

type PublishPost struct {
	Body          string                  `json:"body"`
	Mention       *MentionInput           `json:"mention,omitempty"`
	WorkerContext *WorkerContextSelection `json:"workerContext,omitempty"`
}

type EditPost struct {
	PostID string `json:"postId"`
	Body   string `json:"body"`
}

type CloseThread struct {
	FinalBody string `json:"finalBody,omitempty"`
}

type ReopenThread struct{}

type MentionInput struct {
	Kind string `json:"kind"`
	ID   string `json:"id"`
}

type WorkerContextSelection struct {
	Posts []WorkerContextPost `json:"posts"`
	Note  string              `json:"note,omitempty"`
}

type WorkerContextPost struct {
	PostID   string `json:"postId"`
	Revision int64  `json:"revision"`
}

// InvalidThreadToolOperation carries a structural decode failure through the
// normal permission and operation replay checks.
type InvalidThreadToolOperation struct {
	Action  string
	Failure *ThreadToolError
}

type unsupportedThreadTool string

func (*ReadThread) threadToolAction() string                         { return "read_thread" }
func (*ListThreads) threadToolAction() string                        { return "list_threads" }
func (*PrepareWorkerContext) threadToolAction() string               { return "prepare_worker_context" }
func (*CreateThread) threadToolAction() string                       { return "create_thread" }
func (*UpdateThread) threadToolAction() string                       { return "update_thread" }
func (*PublishPost) threadToolAction() string                        { return "publish_post" }
func (*EditPost) threadToolAction() string                           { return "edit_post" }
func (*CloseThread) threadToolAction() string                        { return "close_thread" }
func (*ReopenThread) threadToolAction() string                       { return "reopen_thread" }
func (invalid *InvalidThreadToolOperation) threadToolAction() string { return invalid.Action }
func (action unsupportedThreadTool) threadToolAction() string        { return string(action) }

func (input ThreadToolInput) Action() string {
	if input.Operation == nil {
		return ""
	}
	return input.Operation.threadToolAction()
}

// UndecodedParamsDigest identifies parameters that could not be represented
// as a known tool operation.
func (input ThreadToolInput) UndecodedParamsDigest() string { return input.paramsDigest }

type threadToolWire[Params any] struct {
	Action      string `json:"action"`
	ThreadID    string `json:"threadId,omitempty"`
	OperationID string `json:"operationId,omitempty"`
	Params      Params `json:"params,omitempty"`
}

// ThreadToolWire represents an HTTP tool request before its operation is decoded.
type ThreadToolWire threadToolWire[json.RawMessage]

func (input ThreadToolInput) MarshalJSON() ([]byte, error) {
	if input.paramsDigest != "" {
		return nil, errors.New("cannot encode undecoded thread tool parameters")
	}
	return json.Marshal(threadToolWire[ThreadToolOperation]{
		Action: input.Action(), ThreadID: input.ThreadID, OperationID: input.OperationID, Params: input.Operation,
	})
}

func (input *ThreadToolInput) UnmarshalJSON(data []byte) error {
	var wire ThreadToolWire
	if err := decodeThreadToolObject(data, &wire); err != nil {
		return err
	}
	decoded, err := wire.Decode()
	if err == nil {
		*input = decoded
	}
	return err
}

func (wire ThreadToolWire) Decode() (ThreadToolInput, error) {
	if wire.Action == "" {
		return ThreadToolInput{}, errors.New("expected one thread tool operation with an action")
	}
	input, err := decodeThreadToolArguments(wire.Action, wire.Params, false)
	if err != nil {
		input = invalidThreadToolInput(wire.Action, wire.Params, err)
	}
	input.ThreadID = wire.ThreadID
	input.OperationID = wire.OperationID
	return input, nil
}

// DecodeThreadToolArguments parses arguments from drivers that send threadId in
// the same JSON object as the tool's parameters.
func DecodeThreadToolArguments(action string, data json.RawMessage, scoped bool) (ThreadToolInput, error) {
	input, err := decodeThreadToolArguments(action, data, true)
	if err == nil {
		return input, nil
	}
	if scoped {
		var fields map[string]json.RawMessage
		if json.Unmarshal(data, &fields) != nil {
			return input, err
		}
		delete(fields, "threadId")
		data, _ = json.Marshal(fields)
	}
	malformed := invalidThreadToolInput(action, data, err)
	malformed.ThreadID = input.ThreadID
	return malformed, nil
}

func invalidThreadToolInput(action string, data json.RawMessage, cause error) ThreadToolInput {
	return ThreadToolInput{
		Operation:    &InvalidThreadToolOperation{Action: action, Failure: &ThreadToolError{Code: "invalid_argument", Message: cause.Error()}},
		paramsDigest: threadToolParamsDigest(data),
	}
}

func threadToolParamsDigest(data json.RawMessage) string {
	canonical := jsontext.Value(data).Clone()
	_ = canonical.Format(jsontext.ReorderRawObjects(true))
	digest := sha256.Sum256(canonical)
	return hex.EncodeToString(digest[:])
}

func decodeThreadToolArguments(action string, data json.RawMessage, flat bool) (ThreadToolInput, error) {
	switch action {
	case "list_threads":
		return decodeThreadToolParams(data, &ListThreads{})
	case "prepare_worker_context":
		return decodeThreadToolParams(data, &PrepareWorkerContext{})
	case "create_thread":
		return decodeThreadToolParams(data, &CreateThread{})
	case "read_thread":
		var args struct {
			threadToolTarget
			ReadThread
		}
		return decodeScopedThreadTool(data, flat, &args, &args.ThreadID, &args.ReadThread)
	case "update_thread":
		var args struct {
			threadToolTarget
			UpdateThread
		}
		return decodeScopedThreadTool(data, flat, &args, &args.ThreadID, &args.UpdateThread)
	case "publish_post":
		var args struct {
			threadToolTarget
			PublishPost
		}
		return decodeScopedThreadTool(data, flat, &args, &args.ThreadID, &args.PublishPost)
	case "edit_post":
		var args struct {
			threadToolTarget
			EditPost
		}
		return decodeScopedThreadTool(data, flat, &args, &args.ThreadID, &args.EditPost)
	case "close_thread":
		var args struct {
			threadToolTarget
			CloseThread
		}
		return decodeScopedThreadTool(data, flat, &args, &args.ThreadID, &args.CloseThread)
	case "reopen_thread":
		var target threadToolTarget
		return decodeScopedThreadTool(data, flat, &target, &target.ThreadID, &ReopenThread{})
	default:
		return ThreadToolInput{Operation: unsupportedThreadTool(action), paramsDigest: threadToolParamsDigest(data)}, nil
	}
}

type threadToolTarget struct {
	ThreadID string `json:"threadId"`
}

func decodeThreadToolParams(data json.RawMessage, operation ThreadToolOperation) (ThreadToolInput, error) {
	if len(data) != 0 {
		if err := decodeThreadToolObject(data, operation); err != nil {
			return ThreadToolInput{}, err
		}
	}
	return ThreadToolInput{Operation: operation}, nil
}

func decodeScopedThreadTool(data json.RawMessage, flat bool, args any, threadID *string, operation ThreadToolOperation) (ThreadToolInput, error) {
	if !flat {
		return decodeThreadToolParams(data, operation)
	}
	err := decodeThreadToolObject(data, args)
	return ThreadToolInput{ThreadID: *threadID, Operation: operation}, err
}

func decodeThreadToolObject(data []byte, target any) error {
	data = bytes.TrimSpace(data)
	if len(data) == 0 || data[0] != '{' {
		return &ThreadToolError{Code: "invalid_argument", Message: "工具参数必须是 JSON 对象"}
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return &ThreadToolError{Code: "invalid_argument", Message: err.Error()}
	}
	if decoder.Decode(new(any)) != io.EOF {
		return &ThreadToolError{Code: "invalid_argument", Message: "工具参数必须是一个 JSON 对象"}
	}
	return nil
}

type ThreadToolError struct {
	Code    string
	Message string
}

func (e *ThreadToolError) Error() string { return e.Message }
