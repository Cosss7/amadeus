package dsh

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"strings"
	"testing"
	"time"
)

func TestClosedRPCIncludesBoundedStartupDiagnostics(t *testing.T) {
	var input bytes.Buffer
	stderr := strings.Repeat("x", 20000) + "\nError: Cannot find module 'missing-engine.js'\n"
	rpc := newRPC(&input, strings.NewReader(""), strings.NewReader(stderr), func(json.RawMessage) {})
	err := rpc.call(context.Background(), "initialize", nil, nil)
	if err == nil || !strings.Contains(err.Error(), "missing-engine.js") || !strings.Contains(err.Error(), "initialize") || len(err.Error()) > 8300 {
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
		})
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
