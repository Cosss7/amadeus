package dsh

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"
)

type rpcReply struct {
	Result json.RawMessage   `json:"result"`
	Error  *rpcResponseError `json:"error"`
}

type rpcResponseError struct {
	Code    *int            `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data"`
}

func (e *rpcResponseError) Error() string { return e.Message }

type rpcTransportError struct {
	method  string
	notSent bool
	cause   error
}

func (e *rpcTransportError) Error() string { return e.method + ": " + e.cause.Error() }
func (e *rpcTransportError) Unwrap() error { return e.cause }

func rpcNotSent(err error) bool {
	var transport *rpcTransportError
	return errors.As(err, &transport) && transport.notSent
}

type rpc struct {
	mu         sync.Mutex
	writing    chan struct{}
	next       int
	pending    map[int]rpcCall
	stdin      io.Writer
	done       chan struct{}
	stderrDone chan struct{}
	tail       []string
	readErr    error
}

type rpcCall struct {
	reply   chan rpcReply
	observe func(rpcReply)
}

func newRPC(stdin io.Writer, stdout, stderr io.Reader, onEvent func(json.RawMessage)) *rpc {
	r := &rpc{stdin: stdin, writing: make(chan struct{}, 1), pending: map[int]rpcCall{}, done: make(chan struct{}), stderrDone: make(chan struct{})}
	go func() {
		defer close(r.stderrDone)
		if closer, ok := stderr.(io.Closer); ok {
			defer closer.Close()
		}
		scanner := bufio.NewScanner(stderr)
		scanner.Buffer(make([]byte, 4096), 1<<20)
		for scanner.Scan() {
			r.mu.Lock()
			line := scanner.Text()
			if len(line) > 4096 {
				line = line[len(line)-4096:]
			}
			r.tail = append(r.tail, line)
			if len(r.tail) > 8 {
				r.tail = r.tail[1:]
			}
			r.mu.Unlock()
		}
	}()
	go func() {
		defer func() {
			r.mu.Lock()
			clear(r.pending)
			close(r.done)
			r.mu.Unlock()
		}()
		if closer, ok := stdout.(io.Closer); ok {
			defer closer.Close()
		}
		scanner := bufio.NewScanner(stdout)
		scanner.Buffer(make([]byte, 8192), 4<<20)
		for scanner.Scan() {
			var message struct {
				ID     int             `json:"id"`
				Method string          `json:"method"`
				Params json.RawMessage `json:"params"`
				rpcReply
			}
			if json.Unmarshal(scanner.Bytes(), &message) != nil {
				continue
			}
			if message.Method == "session.event" {
				onEvent(message.Params)
				continue
			}
			r.mu.Lock()
			pending := r.pending[message.ID]
			delete(r.pending, message.ID)
			r.mu.Unlock()
			if pending.reply != nil {
				if pending.observe != nil {
					pending.observe(message.rpcReply)
				}
				pending.reply <- message.rpcReply
			}
		}
		r.mu.Lock()
		r.readErr = scanner.Err()
		r.mu.Unlock()
	}()
	return r
}
func (r *rpc) call(ctx context.Context, method string, params any, result any) error {
	return r.callObserved(ctx, method, params, result, nil, false)
}

// observe runs at the response's exact position in the incoming stream. It may
// consume already received facts, but must not make another blocking RPC call.
// keepLate retains the observer after a caller timeout until the response or EOF.
func (r *rpc) callObserved(ctx context.Context, method string, params any, result any, observe func(rpcReply), keepLate bool) error {
	r.mu.Lock()
	r.next++
	id := r.next
	reply := make(chan rpcReply, 1)
	r.pending[id] = rpcCall{reply: reply, observe: observe}
	r.mu.Unlock()
	var awaitingLate bool
	defer func() {
		if !awaitingLate {
			r.mu.Lock()
			delete(r.pending, id)
			r.mu.Unlock()
		}
	}()
	data, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params})
	if err != nil {
		return &rpcTransportError{method: method, notSent: true, cause: err}
	}
	sent, err := r.writeRequest(ctx, append(data, '\n'))
	if err != nil {
		if errors.Is(err, io.EOF) {
			err = r.closedCause(ctx)
		}
		awaitingLate = keepLate && sent
		return &rpcTransportError{method: method, notSent: !sent, cause: err}
	}
	var response rpcReply
	select {
	case response = <-reply:
	case <-ctx.Done():
		select {
		case response = <-reply:
		default:
			awaitingLate = keepLate
			return &rpcTransportError{method: method, cause: ctx.Err()}
		}
	case <-r.done:
		select {
		case response = <-reply:
		default:
			return &rpcTransportError{method: method, cause: r.closedCause(ctx)}
		}
	}
	if response.Error != nil {
		return fmt.Errorf("%s: %w", method, response.Error)
	}
	if result != nil {
		if err := json.Unmarshal(response.Result, result); err != nil {
			return fmt.Errorf("%s result: %w", method, err)
		}
	}
	return nil
}

func (r *rpc) writeRequest(ctx context.Context, data []byte) (bool, error) {
	select {
	case r.writing <- struct{}{}:
	case <-ctx.Done():
		return false, ctx.Err()
	case <-r.done:
		return false, io.EOF
	}
	if err := ctx.Err(); err != nil {
		<-r.writing
		return false, err
	}
	select {
	case <-r.done:
		<-r.writing
		return false, io.EOF
	default:
	}
	type writeResult struct {
		sent bool
		err  error
	}
	result := make(chan writeResult, 1)
	go func() {
		n, err := r.stdin.Write(data)
		if n != len(data) && err == nil {
			err = io.ErrShortWrite
		}
		result <- writeResult{sent: n > 0, err: err}
		<-r.writing
	}()
	var err error
	select {
	case reply := <-result:
		return reply.sent, reply.err
	case <-ctx.Done():
		err = ctx.Err()
	case <-r.done:
		err = io.EOF
	}
	select {
	case reply := <-result:
		return reply.sent, reply.err
	default:
		// The pipe may have already accepted bytes. Stop can still time out
		// waiting for the writer and terminate the workload through its scope.
		return true, err
	}
}

func (r *rpc) closedCause(ctx context.Context) error {
	// Startup failures can close stdout just before stderr has drained.
	select {
	case <-r.stderrDone:
	case <-ctx.Done():
	case <-time.After(100 * time.Millisecond):
	}
	r.mu.Lock()
	tail := strings.Join(r.tail, "\n")
	cause := r.readErr
	r.mu.Unlock()
	if cause == nil {
		cause = io.EOF
	}
	if len(tail) > 8192 {
		tail = tail[len(tail)-8192:]
	}
	if tail != "" {
		return fmt.Errorf("dsh stdio closed: %s: %w", tail, cause)
	}
	return fmt.Errorf("dsh stdio closed: %w", cause)
}
