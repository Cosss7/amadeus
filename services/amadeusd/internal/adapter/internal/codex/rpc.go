package codex

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

type rpcMessage struct {
	ID     json.RawMessage `json:"id,omitempty"`
	Method string          `json:"method,omitempty"`
	Params any             `json:"params,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *rpcError       `json:"error,omitempty"`
}

type rpcInput struct {
	rpcMessage
	Params json.RawMessage `json:"params"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type pendingCall struct {
	reply   chan rpcMessage
	observe func(rpcMessage)
}

type toolCallHandler func(json.RawMessage) (toolCallResult, bool)

type rpc struct {
	stdin, stdout, stderr *os.File
	writing               chan struct{}
	done, stderrDone      chan struct{}
	mu                    sync.Mutex
	nextID                int
	pending               map[string]pendingCall
	readErr               error
	stderrTail            stderrTail
}

func newRPC(stdin, stdout, stderr *os.File, notify func(string, json.RawMessage), toolCall toolCallHandler) *rpc {
	r := &rpc{
		stdin: stdin, stdout: stdout, stderr: stderr, done: make(chan struct{}), stderrDone: make(chan struct{}),
		writing: make(chan struct{}, 1), pending: make(map[string]pendingCall),
	}
	go func() {
		defer close(r.stderrDone)
		defer stderr.Close()
		io.Copy(&r.stderrTail, stderr)
	}()
	go r.read(notify, toolCall)
	return r
}

func (r *rpc) read(notify func(string, json.RawMessage), toolCall toolCallHandler) {
	defer r.stdout.Close()
	err := r.readMessages(notify, toolCall)
	r.mu.Lock()
	defer r.mu.Unlock()
	clear(r.pending)
	r.readErr = err
	close(r.done)
}

func (r *rpc) readMessages(notify func(string, json.RawMessage), toolCall toolCallHandler) error {
	scanner := bufio.NewScanner(r.stdout)
	scanner.Buffer(make([]byte, 8192), 16<<20)
	for scanner.Scan() {
		var input rpcInput
		if err := json.Unmarshal(scanner.Bytes(), &input); err != nil {
			return fmt.Errorf("invalid JSON-RPC message: %w", err)
		}
		if input.Method != "" {
			if len(input.ID) == 0 {
				notify(input.Method, input.Params)
			} else if err := r.answerRequest(input, toolCall); err != nil {
				return err
			}
			continue
		}
		id := string(input.ID)
		r.mu.Lock()
		pending, found := r.pending[id]
		delete(r.pending, id)
		r.mu.Unlock()
		if found {
			if pending.observe != nil {
				pending.observe(input.rpcMessage)
			}
			pending.reply <- input.rpcMessage
		}
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	return io.EOF
}

func (r *rpc) answerRequest(message rpcInput, toolCall toolCallHandler) error {
	reply := rpcMessage{ID: message.ID}
	switch message.Method {
	case "item/commandExecution/requestApproval", "item/fileChange/requestApproval":
		reply.Result = json.RawMessage(`{"decision":"decline"}`)
	case "item/tool/call":
		if toolCall != nil {
			if result, handled := toolCall(message.Params); handled {
				reply.Result, _ = json.Marshal(result)
			}
		}
	}
	if reply.Result == nil {
		reply.Error = &rpcError{Code: -32601, Message: "Amadeus does not support this interactive request"}
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	_, err := r.write(ctx, reply)
	return err
}

// sent is true whenever the caller cannot rule out that bytes reached the
// server. Observed calls retain their response handler after a timeout.
func (r *rpc) call(ctx context.Context, method string, params, result any, observe func(rpcMessage)) (sent bool, err error) {
	r.mu.Lock()
	r.nextID++
	id := strconv.Itoa(r.nextID)
	reply := make(chan rpcMessage, 1)
	r.pending[id] = pendingCall{reply: reply, observe: observe}
	r.mu.Unlock()
	defer func() {
		if !sent || observe == nil {
			r.mu.Lock()
			delete(r.pending, id)
			r.mu.Unlock()
		}
		if err != nil {
			err = fmt.Errorf("%s: %w", method, err)
		}
	}()
	sent, err = r.write(ctx, rpcMessage{ID: json.RawMessage(id), Method: method, Params: params})
	if err != nil {
		return sent, err
	}
	var response rpcMessage
	select {
	case response = <-reply:
	case <-r.done:
		select {
		case response = <-reply:
		default:
			return sent, r.cause()
		}
	case <-ctx.Done():
		return sent, ctx.Err()
	}
	if response.Error != nil {
		return sent, fmt.Errorf("Codex RPC %d: %s", response.Error.Code, response.Error.Message)
	}
	if len(response.Result) == 0 {
		return sent, errors.New("Codex response is missing its result")
	}
	if result != nil {
		return sent, json.Unmarshal(response.Result, result)
	}
	return sent, nil
}

func (r *rpc) write(ctx context.Context, message rpcMessage) (bool, error) {
	data, err := json.Marshal(message)
	if err != nil {
		return false, err
	}
	select {
	case r.writing <- struct{}{}:
	case <-ctx.Done():
		return false, ctx.Err()
	case <-r.done:
		return false, r.cause()
	}
	if err := ctx.Err(); err != nil {
		<-r.writing
		return false, err
	}
	select {
	case <-r.done:
		<-r.writing
		return false, r.cause()
	default:
	}
	type writeResult struct {
		count int
		err   error
	}
	finished := make(chan writeResult, 1)
	go func() {
		data = append(data, '\n')
		n, err := r.stdin.Write(data)
		if err == nil && n != len(data) {
			err = io.ErrShortWrite
		}
		finished <- writeResult{count: n, err: err}
		<-r.writing
	}()
	select {
	case result := <-finished:
		return result.count > 0, result.err
	case <-ctx.Done():
		return true, ctx.Err()
	case <-r.done:
		return true, r.cause()
	}
}

func (r *rpc) cause() error {
	select {
	case <-r.stderrDone:
	case <-time.After(75 * time.Millisecond):
	}
	r.mu.Lock()
	err := r.readErr
	r.mu.Unlock()
	if tail := r.stderrTail.text(); tail != "" {
		return fmt.Errorf("Codex App Server stderr: %s: %w", tail, err)
	}
	return err
}

type stderrTail struct {
	mu   sync.Mutex
	data []byte
}

func (t *stderrTail) Write(data []byte) (int, error) {
	const limit = 8192
	t.mu.Lock()
	defer t.mu.Unlock()
	n := len(data)
	if n >= limit {
		t.data = append(t.data[:0], data[n-limit:]...)
		return n, nil
	}
	if excess := len(t.data) + n - limit; excess > 0 {
		t.data = append(t.data[:0], t.data[excess:]...)
	}
	t.data = append(t.data, data...)
	return n, nil
}

func (t *stderrTail) text() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return strings.TrimSpace(string(t.data))
}
