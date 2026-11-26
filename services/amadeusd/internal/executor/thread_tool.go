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
	var input p.ThreadToolInput
	decoder := json.NewDecoder(http.MaxBytesReader(w, request.Body, 2<<20))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil || input.Action == "" || decoder.Decode(new(any)) != io.EOF {
		localPostError(w, http.StatusBadRequest, "invalid_argument", "expected one thread tool operation with an action")
		return
	}
	r.mu.Lock()
	instanceID, err := r.activeToolInstance(scope)
	handler := r.threadToolHandler
	r.mu.Unlock()
	if err != nil || handler == nil {
		localPostError(w, http.StatusServiceUnavailable, "unavailable", "thread tools are unavailable")
		return
	}
	if instanceID == "" {
		localPostError(w, http.StatusConflict, "activity_inactive", "this activity no longer accepts thread tool operations")
		return
	}
	result, err := handler(request.Context(), p.ThreadToolRequest{
		Execution: scope.Execution, CommandID: scope.CommandID, InstanceID: instanceID,
		Action: input.Action, ThreadID: input.ThreadID, OperationID: input.OperationID, Params: input.Params,
	})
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
		case "conflict":
			status = http.StatusConflict
		}
		localPostError(w, status, failure.Code, failure.Message)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(result)
}
