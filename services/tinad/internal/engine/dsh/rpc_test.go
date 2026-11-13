package dsh

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"
	"testing"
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
