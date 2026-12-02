package dsh

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"
	"time"
)

func TestClosedRPCIncludesBoundedStartupDiagnostics(t *testing.T) {
	var input bytes.Buffer
	stderr := strings.Repeat("x", 20000) + "\nError: Cannot find module 'missing-driver.js'\n"
	rpc := newRPC(&input, strings.NewReader(""), strings.NewReader(stderr), func(json.RawMessage) {})
	err := rpc.call(context.Background(), "initialize", nil, nil)
	if err == nil || !strings.Contains(err.Error(), "missing-driver.js") || !strings.Contains(err.Error(), "initialize") || len(err.Error()) > 8300 {
		t.Fatalf("startup diagnostic missing or unbounded: %v", err)
	}
}

func TestResponseObserverRunsBeforeFollowingNotification(t *testing.T) {
	nativeInput, clientInput := io.Pipe()
	clientOutput, nativeOutput := io.Pipe()
	defer nativeInput.Close()
	defer clientInput.Close()
	defer nativeOutput.Close()
	var order []string
	notified := make(chan struct{})
	rpc := newRPC(clientInput, clientOutput, strings.NewReader(""), func(json.RawMessage) {
		order = append(order, "notification")
		close(notified)
	})
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	completed := make(chan error, 1)
	go func() {
		completed <- rpc.callObserved(ctx, "session/wait", map[string]string{"sessionId": "root"}, nil, func(rpcReply) {
			order = append(order, "response")
		}, false)
	}()
	var request struct{ ID int }
	if err := json.NewDecoder(nativeInput).Decode(&request); err != nil {
		t.Fatal(err)
	}
	var frames bytes.Buffer
	encoder := json.NewEncoder(&frames)
	encoder.Encode(map[string]any{"id": request.ID, "result": map[string]any{}})
	encoder.Encode(map[string]any{"method": "session.event", "params": map[string]any{}})
	if _, err := nativeOutput.Write(frames.Bytes()); err != nil {
		t.Fatal(err)
	}
	select {
	case <-notified:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if strings.Join(order, ",") != "response,notification" {
		t.Fatal("response boundary reordered", order)
	}
	if err := <-completed; err != nil {
		t.Fatal(err)
	}
}

func TestRemoteRPCErrorRetainsWireDetails(t *testing.T) {
	output := strings.NewReader(`{"jsonrpc":"2.0","id":1,"error":{"code":-32603,"message":"native error","data":{"phase":"native"}}}` + "\n")
	nativeInput, clientInput := io.Pipe()
	nativeOutput, clientOutput := io.Pipe()
	defer nativeInput.Close()
	defer clientInput.Close()
	defer clientOutput.Close()
	defer nativeOutput.Close()
	transport := newRPC(clientInput, nativeOutput, strings.NewReader(""), func(json.RawMessage) {})
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	// A response is only written after the request is sent.
	go func() {
		defer nativeInput.Close()
		if bufio.NewScanner(nativeInput).Scan() {
			io.Copy(clientOutput, output)
		}
	}()
	err := transport.call(ctx, "session/prompt", nil, nil)
	var response *rpcResponseError
	if !errors.As(err, &response) || response.Code == nil || *response.Code != -32603 || response.Message != "native error" || string(response.Data) != `{"phase":"native"}` || rpcNotSent(err) {
		t.Fatalf("remote error lost its identity: %T %v", err, err)
	}
}

type blockedRPCWriter struct {
	started chan struct{}
	release chan struct{}
}

func (w blockedRPCWriter) Write([]byte) (int, error) {
	close(w.started)
	<-w.release
	return 0, io.ErrClosedPipe
}

func TestBlockedRPCWriteLeavesAcceptanceUnknownAndAllowsStopTimeout(t *testing.T) {
	writer := blockedRPCWriter{started: make(chan struct{}), release: make(chan struct{})}
	defer close(writer.release)
	stdout, peer := io.Pipe()
	defer peer.Close()
	transport := newRPC(writer, stdout, strings.NewReader(""), func(json.RawMessage) {})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	submission := make(chan error, 1)
	go func() { submission <- transport.call(ctx, "session/prompt", nil, nil) }()
	select {
	case <-writer.started:
	case <-time.After(time.Second):
		t.Fatal("write never started")
	}
	cancel()
	select {
	case err := <-submission:
		if !errors.Is(err, context.Canceled) || rpcNotSent(err) {
			t.Fatalf("blocked write was not acknowledged as uncertain: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("pipe prevented the caller from observing its timeout")
	}
	stopCtx, stopCancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer stopCancel()
	if err := transport.call(stopCtx, "shutdown", nil, nil); !errors.Is(err, context.DeadlineExceeded) || !rpcNotSent(err) {
		t.Fatalf("shutdown could not time out while queued behind the blocked write: %v", err)
	}
}
