package executor

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func (r *Executor) SetThreadToolHandler(handler func(context.Context, p.ThreadToolRequest) (any, error)) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.threadToolHandler = handler
}

func (r *Executor) serveThreadTool(w http.ResponseWriter, request *http.Request) {
	if request.Method != http.MethodPost {
		localPostError(w, http.StatusMethodNotAllowed, "method_not_allowed", "thread tools require POST")
		return
	}
	credential, bearer := strings.CutPrefix(request.Header.Get("Authorization"), "Bearer ")
	r.mu.Lock()
	scope, authenticated := r.postGateway.scopes[credential]
	r.mu.Unlock()
	if !bearer || !authenticated {
		localPostError(w, http.StatusForbidden, "invocation_unavailable", "current activity invocation is invalid")
		return
	}
	var wire p.ThreadToolWire
	decoder := json.NewDecoder(http.MaxBytesReader(w, request.Body, 2<<20))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&wire) != nil || wire.Action == "" || decoder.Decode(new(any)) != io.EOF {
		localPostError(w, http.StatusBadRequest, "invalid_argument", "expected one thread tool operation with an action")
		return
	}
	var result any
	call, err := r.threadToolCaller(scope)
	if err == nil {
		var input p.ThreadToolInput
		input, err = wire.Decode()
		if err == nil {
			result, err = call(request.Context(), input)
		}
	}
	if err != nil {
		var failure *p.ThreadToolError
		if !errors.As(err, &failure) {
			localPostError(w, http.StatusServiceUnavailable, "unavailable", "thread tool result is unavailable")
			return
		}
		status := http.StatusUnprocessableEntity
		switch failure.Code {
		case "invalid_argument":
			status = http.StatusBadRequest
		case "forbidden":
			status = http.StatusForbidden
		case "not_found":
			status = http.StatusNotFound
		case "conflict", "activity_inactive":
			status = http.StatusConflict
		case "unavailable":
			status = http.StatusServiceUnavailable
		}
		localPostError(w, status, failure.Code, failure.Message)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(result)
}

func (r *Executor) callThreadTool(ctx context.Context, scope postScope, input p.ThreadToolInput) (any, error) {
	call, err := r.threadToolCaller(scope)
	if err != nil {
		return nil, err
	}
	return call(ctx, input)
}

func (r *Executor) threadToolCaller(scope postScope) (func(context.Context, p.ThreadToolInput) (any, error), error) {
	r.mu.Lock()
	instanceID, err := r.activeToolInstance(scope)
	handler := r.threadToolHandler
	r.mu.Unlock()
	if err != nil || handler == nil {
		return nil, &p.ThreadToolError{Code: "unavailable", Message: "thread tools are unavailable"}
	}
	if instanceID == "" {
		return nil, &p.ThreadToolError{Code: "activity_inactive", Message: "this activity no longer accepts thread tool operations"}
	}
	return func(ctx context.Context, input p.ThreadToolInput) (any, error) {
		return handler(ctx, p.ThreadToolRequest{
			Execution: scope.Execution, CommandID: scope.CommandID, InstanceID: instanceID, Input: input,
		})
	}, nil
}
