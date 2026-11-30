package dsh

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter"
)

// A real subprocess implementing the documented native transport. Persistence
// intentionally uses a file so Resume cannot succeed by inventing a new ID.
func TestSDKFixture(t *testing.T) {
	fixture := ""
	for i, arg := range os.Args {
		if arg == "--sdk-fixture" && i+1 < len(os.Args) {
			fixture = os.Args[i+1]
		}
	}
	if fixture == "" {
		return
	}
	scanner := bufio.NewScanner(os.Stdin)
	encoder := json.NewEncoder(os.Stdout)
	current := ""
	waits := 0
	emit := func(sessionID, kind string, body any) {
		encoder.Encode(map[string]any{"method": "session.event", "params": map[string]any{"sessionId": sessionID, "event": map[string]any{"type": kind, "data": body}}})
	}
	for scanner.Scan() {
		var request struct {
			ID     int    `json:"id"`
			Method string `json:"method"`
			Params struct {
				SessionID     string `json:"sessionId"`
				ContentBlocks []struct {
					Text string `json:"text"`
				} `json:"contentBlocks"`
			} `json:"params"`
		}
		if json.Unmarshal(scanner.Bytes(), &request) != nil {
			continue
		}
		response := map[string]any{"jsonrpc": "2.0", "id": request.ID, "result": map[string]any{}}
		nativePath := filepath.Join(fixture, request.Params.SessionID+".history")
		switch request.Method {
		case "initialize":
			if stringsContain(os.Args, "--initialize-fails") {
				delete(response, "result")
				response["error"] = map[string]any{"message": "fixture initialization rejected"}
			}
		case "session/resume":
			if len(os.Args) > 0 && stringsContain(os.Args, "--old-sdk") {
				delete(response, "result")
				response["error"] = map[string]any{"message": "unknown DeepSeek Harness SDK runtime method: session/resume"}
				break
			}
			if request.Params.SessionID == "" {
				delete(response, "result")
				response["error"] = map[string]any{"message": "session/resume requires a non-empty sessionId string"}
				break
			}
			if _, err := os.Stat(nativePath); err != nil {
				delete(response, "result")
				response["error"] = map[string]any{"message": "history not found"}
			}
		case "session/working-directory/get":
			if stringsContain(os.Args, "--prepare-fails") {
				delete(response, "result")
				response["error"] = map[string]any{"code": -32603, "message": "fixture session store rejected creation"}
				break
			}
			os.WriteFile(nativePath, []byte("durable native history"), 0600)
			response["result"] = map[string]any{"cwd": fixture}
		case "session/prompt":
			os.WriteFile(nativePath, []byte("durable native history"), 0600)
			waits = 0
			if len(request.Params.ContentBlocks) > 0 {
				current = request.Params.ContentBlocks[0].Text
			}
			if current == "prompt-error" || current == "unknown-and-exit" {
				delete(response, "result")
				response["error"] = map[string]any{"code": -32603, "message": "fixture prompt error after dispatch"}
				encoder.Encode(response)
				if current == "unknown-and-exit" {
					os.Exit(0)
				}
				continue
			}
			response["result"] = map[string]any{"messageId": "accepted-native-message"}
			encoder.Encode(response)
			data := func(kind string, body any) {
				emit(request.Params.SessionID, kind, body)
			}
			data("turn/start", map[string]any{})
			if len(request.Params.ContentBlocks) > 0 && request.Params.ContentBlocks[0].Text == "crash" {
				os.Exit(42)
			}
			if len(request.Params.ContentBlocks) > 0 && request.Params.ContentBlocks[0].Text == "hang" {
				continue
			}
			data("assistant/message", map[string]any{"message": map[string]any{"content": []map[string]string{{"type": "text", "text": "native answer"}}}})
			if current == "empty-last" {
				data("assistant/message", map[string]any{"message": map[string]any{"content": []any{}}})
			}
			if current != "no-terminal" && current != "wait-recovers" {
				data("turn/end", map[string]any{"reason": map[string]string{"kind": "completed"}})
			}
			continue
		case "session/wait":
			waits++
			if current == "hang" {
				continue
			}
			if current == "wait-rejected" {
				delete(response, "result")
				response["error"] = map[string]any{"message": "native work could not be observed"}
			}
			if current == "wait-recovers" && waits == 1 {
				delete(response, "result")
				response["error"] = map[string]any{"code": -32603, "message": "native work could not be observed"}
				encoder.Encode(response)
				emit(request.Params.SessionID, "assistant/message", map[string]any{"message": map[string]any{"content": []map[string]string{{"type": "text", "text": "recovered answer"}}}})
				emit(request.Params.SessionID, "turn/end", map[string]any{"reason": map[string]string{"kind": "completed"}})
				continue
			}
			if current == "multiple-turns" {
				data := func(sessionID, kind string, body any) {
					encoder.Encode(map[string]any{"method": "session.event", "params": map[string]any{"sessionId": sessionID, "event": map[string]any{"type": kind, "data": body}}})
				}
				data(request.Params.SessionID, "turn/start", map[string]any{})
				data(request.Params.SessionID, "assistant/message", map[string]any{"message": map[string]any{"content": []map[string]string{{"type": "text", "text": "final root answer"}}}})
				data(request.Params.SessionID, "turn/end", map[string]any{"reason": map[string]string{"kind": "completed"}})
				data("native-child", "assistant/message", map[string]any{"message": map[string]any{"content": []map[string]string{{"type": "text", "text": "child answer"}}}})
				data("native-child", "turn/end", map[string]any{"reason": map[string]string{"kind": "error"}})
			}
			if current == "after-wait-notification" {
				encoder.Encode(response)
				encoder.Encode(map[string]any{"method": "session.event", "params": map[string]any{"sessionId": request.Params.SessionID, "event": map[string]any{"type": "assistant/message", "data": map[string]any{"message": map[string]any{"content": []map[string]string{{"type": "text", "text": "outside the completed interval"}}}}}}})
				continue
			}
		}
		encoder.Encode(response)
	}
	os.Exit(0)
}

func stringsContain(values []string, value string) bool {
	for _, candidate := range values {
		if candidate == value {
			return true
		}
	}
	return false
}

func sdkExecutionAdapter(t *testing.T, driver *Driver) *adapter.Adapter {
	t.Helper()
	// TestSDKFixture implements the execution RPCs and expects input on stdin.
	executionDriver := struct {
		adapter.Driver
		adapter.Resumer
	}{Driver: driver, Resumer: driver}
	engines, err := adapter.New(t.Context(), executionDriver)
	if err != nil {
		t.Fatal(err)
	}
	return engines
}

func TestLegacySDKResumeIsNarrowedWithoutCreatingReplacement(t *testing.T) {
	directory := t.TempDir()
	driver := &Driver{Options: Options{Command: []string{os.Args[0], "-test.run=TestSDKFixture", "--", "--sdk-fixture", directory, "--old-sdk"}, Home: directory}}
	engines := sdkExecutionAdapter(t, driver)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	options := adapter.OpenOptions{SessionID: "old", Config: p.SessionConfig{EngineID: "dsh", Cwd: directory}}
	session, err := engines.Open(ctx, options)
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close(ctx)
	input := p.Input{CommandID: "legacy", Execution: p.Execution{ProjectID: "p", RunID: "r", AgentID: "a", SessionID: "old", ActivityID: "turn"}, InstanceID: session.Info().InstanceID, Text: "normal"}
	if _, err := session.Submit(ctx, input); err != nil {
		t.Fatal(err)
	}
	var result *p.Result
	for result == nil {
		select {
		case update := <-session.Updates():
			result = update.Result
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	if session.Info().Capabilities.Resume {
		t.Fatal("unsupported capability advertised")
	}
	if result.Handle == nil || result.Handle.Binding != (p.SessionBinding{Home: directory, Cwd: directory}) {
		t.Fatalf("native history has incorrect binding: %+v", result.Handle)
	}
	session.Close(ctx)
	if _, err := engines.Resume(ctx, *result.Handle, options); !errors.Is(err, adapter.ErrUnsupported) {
		t.Fatal(err)
	}
}
func TestNativeSessionIdentityResumeAndProcessCancel(t *testing.T) {
	directory := t.TempDir()
	driver := &Driver{Options: Options{Command: []string{os.Args[0], "-test.run=TestSDKFixture", "--", "--sdk-fixture", directory}, Home: directory}}
	engines := sdkExecutionAdapter(t, driver)
	options := adapter.OpenOptions{SessionID: "logical-session", Config: p.SessionConfig{EngineID: "dsh", Cwd: directory}}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	session, err := engines.Open(ctx, options)
	if err != nil {
		t.Fatal(err)
	}
	in := p.Input{CommandID: "command-1", Execution: p.Execution{ProjectID: "p", RunID: "r", AgentID: "a", SessionID: options.SessionID, ActivityID: "first"}, InstanceID: session.Info().InstanceID, Text: "normal"}
	receipt, err := session.Submit(ctx, in)
	if err != nil || receipt.Admission != p.Accepted {
		t.Fatal(receipt, err)
	}
	var terminal *p.Result
	for terminal == nil {
		select {
		case update := <-session.Updates():
			if err := update.Validate(); err != nil {
				t.Fatal(err)
			}
			terminal = update.Result
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	if terminal.State != p.Completed || terminal.Output != "native answer" || terminal.Handle == nil {
		t.Fatal(terminal)
	}
	if replay, err := session.Submit(ctx, in); err != nil || replay != receipt {
		t.Fatalf("repeated input returned %+v, %v", replay, err)
	}
	changed := in
	changed.Text = "different input"
	if _, err := session.Submit(ctx, changed); !errors.Is(err, adapter.ErrConflict) {
		t.Fatalf("reused command with different input: %v", err)
	}
	handle := *terminal.Handle
	if _, err := session.Close(ctx); err != nil {
		t.Fatal(err)
	}
	resumed, err := engines.Resume(ctx, handle, options)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		resumed.Close(cleanup)
	})
	if resumed.Info().InstanceID == in.InstanceID {
		t.Fatal("resume reused a runtime identity")
	}
	in.CommandID, in.InstanceID, in.Text = "command-2", resumed.Info().InstanceID, "hang"
	in.Execution.ActivityID = "second"
	if _, err := resumed.Submit(ctx, in); err != nil {
		t.Fatal(err)
	}
	select {
	case <-resumed.Updates():
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	proof, err := resumed.(adapter.Interrupter).Interrupt(ctx, "second")
	if err != nil || !proof.ConfirmsStop() || proof.SessionUsable {
		t.Fatal(proof, err)
	}
	for update := range resumed.Updates() {
		if update.Result != nil {
			t.Fatalf("closing a process invented a model result: %+v", update.Result)
		}
	}
	missing := handle
	missing.NativeID = "missing-history"
	if _, err := engines.Resume(ctx, missing, options); err == nil {
		t.Fatal("missing history silently became a new session")
	}
}

func TestConstructorFailureRetainsActualProcessStopEvidence(t *testing.T) {
	directory := t.TempDir()
	driver := &Driver{Options: Options{Command: []string{os.Args[0], "-test.run=TestSDKFixture", "--", "--sdk-fixture", directory, "--initialize-fails"}, Home: directory}}
	engines := sdkExecutionAdapter(t, driver)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, err := engines.Open(ctx, adapter.OpenOptions{SessionID: "failed-open", Config: p.SessionConfig{EngineID: "dsh", Cwd: directory}})
	var opened *adapter.OpenError
	if !errors.As(err, &opened) || opened.Stop == nil || !opened.Stop.ConfirmsStop() || opened.InstanceID == "" || opened.Handle != nil || opened.Stop.Root != p.ExitExited || opened.Stop.Workload != p.ExitExited {
		t.Fatal("initialization failure discarded observed subprocess cleanup", opened, err)
	}
}

func TestFailedProcessLaunchIsExplicitlyUnconstructed(t *testing.T) {
	directory := t.TempDir()
	launcher := filepath.Join(directory, "bad-dsh.exe")
	if err := os.WriteFile(launcher, []byte("not an executable"), 0700); err != nil {
		t.Fatal(err)
	}
	driver := &Driver{Options: Options{Command: []string{launcher}, Home: directory}}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, err := driver.Create(ctx, adapter.OpenOptions{SessionID: "launch-failed", Config: p.SessionConfig{EngineID: "dsh", Cwd: directory}})
	var opened *adapter.OpenError
	if !errors.As(err, &opened) || !opened.BeforeConstruction || opened.Stop == nil || !opened.Stop.ConfirmsStop() || opened.InstanceID != "" || opened.Handle != nil {
		t.Fatalf("failed process launch lost its not-created evidence: %T %v", err, err)
	}
}

func TestPreparationFailureNeverSendsPrompt(t *testing.T) {
	directory := t.TempDir()
	driver := &Driver{Options: Options{Command: []string{os.Args[0], "-test.run=TestSDKFixture", "--", "--sdk-fixture", directory, "--prepare-fails"}, Home: directory}}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	opened, err := driver.Create(ctx, adapter.OpenOptions{SessionID: "prepare-failed", Config: p.SessionConfig{EngineID: "dsh", Cwd: directory}})
	if err != nil {
		t.Fatal(err)
	}
	session := opened.(*Session)
	defer session.Close(ctx)
	input := p.Input{CommandID: "prepare", Execution: p.Execution{ProjectID: "p", RunID: "r", AgentID: "a", SessionID: "prepare-failed", ActivityID: "a"}, InstanceID: session.Info().InstanceID, Text: "should not be sent"}
	receipt, err := session.Submit(ctx, input)
	if err != nil || receipt.Admission != p.Rejected || receipt.Phase != p.PhasePrepare || receipt.SessionNotCreated || receipt.Failure == nil || !strings.Contains(receipt.Failure.Message, "fixture session store rejected creation") {
		t.Fatal(receipt, err)
	}
	if _, err := os.Stat(filepath.Join(directory, session.nativeID+".history")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("prompt was sent after failed preparation: %v", err)
	}
}

func TestGenericRemotePromptErrorCannotProveRejection(t *testing.T) {
	directory := t.TempDir()
	driver := &Driver{Options: Options{Command: []string{os.Args[0], "-test.run=TestSDKFixture", "--", "--sdk-fixture", directory}, Home: directory}}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	session, err := driver.Create(ctx, adapter.OpenOptions{SessionID: "logical", Config: p.SessionConfig{EngineID: "dsh", Cwd: directory}})
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close(ctx)
	input := p.Input{CommandID: "prompt", Execution: p.Execution{ProjectID: "p", RunID: "r", AgentID: "a", SessionID: "logical", ActivityID: "a"}, InstanceID: session.Info().InstanceID, Text: "prompt-error"}
	receipt, err := session.Submit(ctx, input)
	if err != nil || receipt.Admission != p.Unknown || receipt.Phase != p.PhaseSubmit || receipt.Handle == nil || receipt.Failure == nil || !strings.Contains(receipt.Failure.Message, "fixture prompt error after dispatch") {
		t.Fatal(receipt, err)
	}
}
