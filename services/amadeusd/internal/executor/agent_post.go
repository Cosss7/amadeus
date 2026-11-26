package executor

import (
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/posttool"
)

type postOperation struct {
	Request p.AgentPostRequest `json:"request"`
	Result  *p.AgentPostResult `json:"result,omitempty"`
}

func postFrameID(requestID string) string { return "post-" + requestID }

func (j *journal) getAgentPost(id string) (postOperation, bool, error) {
	var operation postOperation
	var data []byte
	err := j.db.QueryRow("select body from agent_post where id=?", id).Scan(&data)
	if errors.Is(err, sql.ErrNoRows) {
		return operation, false, nil
	}
	if err != nil {
		return operation, false, err
	}
	err = json.Unmarshal(data, &operation)
	return operation, true, err
}

func (j *journal) putAgentPost(operation postOperation) error {
	data, err := json.Marshal(operation)
	if err != nil {
		return err
	}
	frameID := postFrameID(operation.Request.RequestID)
	frame, err := p.Encode(frameID, operation.Request)
	if err != nil {
		return err
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	tx, err := j.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec("insert into agent_post(id,frame_id,body) values(?,?,?) on conflict(id) do update set body=excluded.body", operation.Request.RequestID, frameID, data); err != nil {
		return err
	}
	if operation.Result == nil {
		_, err = tx.Exec("insert into outbox(id,frame) values(?,?) on conflict(id) do nothing", frameID, frame)
	} else {
		_, err = tx.Exec("delete from outbox where id=?", frameID)
	}
	if err != nil {
		return err
	}
	return tx.Commit()
}

type postScope struct {
	CommandID string
	Execution p.Execution
	File      string
}

type postGateway struct {
	server             *http.Server
	endpoint           string
	threadToolEndpoint string
	directory          string
	command            string
	scopes             map[string]postScope // protected by Executor.mu
	closeOnce          sync.Once
	closeErr           error
}

func (r *Executor) startPostGateway() error {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	directory, err := os.MkdirTemp("", "amadeus-invocations-")
	if err != nil {
		listener.Close()
		return err
	}
	command, err := os.Executable()
	if err != nil {
		listener.Close()
		os.Remove(directory)
		return err
	}
	command, err = filepath.Abs(command)
	if err != nil {
		listener.Close()
		os.Remove(directory)
		return err
	}
	base := "http://" + listener.Addr().String()
	gateway := &postGateway{
		endpoint: base + "/post", threadToolEndpoint: base + "/thread-tool",
		directory: directory, command: command, scopes: map[string]postScope{},
	}
	handler := http.NewServeMux()
	handler.HandleFunc("/thread-tool", r.serveThreadTool)
	handler.HandleFunc("/", r.serveAgentPost)
	gateway.server = &http.Server{Handler: handler, ReadHeaderTimeout: 3 * time.Second, IdleTimeout: 5 * time.Second}
	r.postGateway = gateway
	go gateway.server.Serve(listener)
	return nil
}

func (g *postGateway) close() error {
	g.closeOnce.Do(func() {
		err := g.server.Close()
		for _, scope := range g.scopes {
			os.Remove(scope.File)
		}
		g.closeErr = errors.Join(err, os.Remove(g.directory))
	})
	return g.closeErr
}

func (r *Executor) postEnvironment(dispatch p.Dispatch) (map[string]string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	gateway := r.postGateway
	credential := newID() + newID()
	file := filepath.Join(gateway.directory, newID()+".json")
	data, err := json.Marshal(posttool.Invocation{Endpoint: gateway.endpoint, Credential: credential})
	if err != nil {
		return nil, err
	}
	if err := os.WriteFile(file, data, 0600); err != nil {
		return nil, err
	}
	gateway.scopes[credential] = postScope{CommandID: dispatch.CommandID, Execution: dispatch.Execution, File: file}
	return map[string]string{
		"AMADEUS_POST_COMMAND":         gateway.command,
		"AMADEUS_INVOCATION_FILE":      file,
		"AMADEUS_THREAD_TOOL_ENDPOINT": gateway.threadToolEndpoint,
	}, nil
}

// activeToolInstance checks whether the scope can admit a new operation. Executor.mu must be held.
func (r *Executor) activeToolInstance(scope postScope) (string, error) {
	record, found, err := r.journal.get(scope.CommandID)
	if err != nil {
		return "", err
	}
	if !found || r.closed || !r.active[scope.CommandID] || record.Execution != scope.Execution || record.Result != nil || record.ObservedResult != nil || r.terminals[scope.CommandID] != nil || record.CancelRequested || record.Stage != "submitting" {
		return "", nil
	}
	return record.Receipt.InstanceID, nil
}

func localPostError(w http.ResponseWriter, status int, code, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(struct {
		Failure p.Failure `json:"failure"`
	}{p.Failure{Code: code, Message: message}})
}

func (r *Executor) serveAgentPost(w http.ResponseWriter, request *http.Request) {
	if request.Method != http.MethodPost || request.URL.Path != "/post" {
		localPostError(w, 404, "not_found", "posting operation is unavailable")
		return
	}
	credential := strings.TrimPrefix(request.Header.Get("Authorization"), "Bearer ")
	var input posttool.Input
	decoder := json.NewDecoder(http.MaxBytesReader(w, request.Body, 2<<20))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil || strings.TrimSpace(input.ID) == "" || len(input.Body) > 1<<20 {
		localPostError(w, 400, "invalid_argument", "a stable operation id and body up to 1 MiB are required")
		return
	}
	var extra any
	if decoder.Decode(&extra) != io.EOF {
		localPostError(w, 400, "invalid_argument", "expected one posting operation")
		return
	}
	r.mu.Lock()
	scope, exists := r.postGateway.scopes[credential]
	if !exists || credential == "" {
		r.mu.Unlock()
		localPostError(w, 403, "invocation_unavailable", "current activity invocation is invalid")
		return
	}
	id := fmt.Sprintf("agent-post-%x", sha256.Sum256([]byte(scope.CommandID+"\x00"+strings.TrimSpace(input.ID))))
	operation, prior, err := r.journal.getAgentPost(id)
	if err == nil && prior && operation.Request.Body != input.Body {
		r.mu.Unlock()
		localPostError(w, 409, "conflict", "the same operation id cannot be used with a different body")
		return
	}
	if err == nil && !prior {
		instanceID, instanceErr := r.activeToolInstance(scope)
		err = instanceErr
		if err == nil && instanceID == "" {
			r.mu.Unlock()
			localPostError(w, 409, "activity_inactive", "this activity no longer accepts new posts")
			return
		}
		if err == nil {
			operation.Request = p.AgentPostRequest{RequestID: id, CommandID: scope.CommandID, Execution: scope.Execution, InstanceID: instanceID, Body: input.Body}
			err = r.journal.putAgentPost(operation)
		}
	}
	r.mu.Unlock()
	if err != nil {
		localPostError(w, 503, "result_unknown", "publication is unconfirmed; retry with the same id and body")
		return
	}
	r.notify()
	ticker := time.NewTicker(30 * time.Millisecond)
	defer ticker.Stop()
	for {
		if operation.Result != nil {
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(operation.Result)
			return
		}
		select {
		case <-request.Context().Done():
			return
		case <-r.ctx.Done():
			localPostError(w, 503, "result_unknown", "publication is unconfirmed; retry with the same id and body")
			return
		case <-ticker.C:
		}
		operation, _, err = r.journal.getAgentPost(id)
		if err != nil {
			localPostError(w, 503, "result_unknown", "publication is unconfirmed; retry with the same id and body")
			return
		}
	}
}

func (r *Executor) acceptAgentPostResult(result p.AgentPostResult) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	operation, exists, err := r.journal.getAgentPost(result.RequestID)
	if err != nil {
		return err
	}
	if !exists || operation.Request.Execution != result.Execution || operation.Request.CommandID != result.CommandID || operation.Request.InstanceID != result.InstanceID {
		return fmt.Errorf("agent post result does not match a persisted request")
	}
	if operation.Result != nil && !reflect.DeepEqual(operation.Result, &result) {
		return fmt.Errorf("agent post result changed")
	}
	operation.Result = &result
	return r.journal.putAgentPost(operation)
}
