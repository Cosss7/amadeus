package dsh

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"strings"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
)

func TestSDKWaitOwnsFinalRootOutput(t *testing.T) {
	for _, test := range []struct {
		input, output string
	}{
		{"multiple-turns", "final root answer"},
		{"empty-last", ""},
		{"after-wait-notification", "native answer"},
	} {
		t.Run(test.input, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			session, input := outputFixture(t, ctx, test.input)
			var seq uint64
			for {
				select {
				case update, ok := <-session.Updates():
					if !ok {
						t.Fatal("stream closed before proven completion")
					}
					if err := update.Validate(); err != nil {
						t.Fatal(err)
					}
					if update.Event != nil {
						if update.Event.Seq <= seq {
							t.Fatal("non-monotonic event", update.Event)
						}
						seq = update.Event.Seq
						continue
					}
					result := update.Result
					if result == nil {
						continue
					}
					if result.Execution != input.Execution || result.Seq <= seq || result.State != p.Completed || result.Output != test.output {
						t.Fatalf("wrong final root output: %+v", result)
					}
					return
				case <-ctx.Done():
					t.Fatal(ctx.Err())
				}
			}
		})
	}
}

func TestUnprovenSDKWaitRetainsUnknownWithoutInventingTerminal(t *testing.T) {
	for _, text := range []string{"wait-rejected", "no-terminal"} {
		t.Run(text, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			session, input := outputFixture(t, ctx, text)
			var issue *p.ExecutionIssue
			for issue == nil {
				select {
				case update, ok := <-session.Updates():
					if !ok {
						t.Fatal("observation failure closed the native stream")
					}
					if update.Result != nil {
						t.Fatalf("unproven wait became a terminal: %+v", update.Result)
					}
					issue = update.Issue
				case <-ctx.Done():
					t.Fatal(ctx.Err())
				}
			}
			if issue.Phase != p.PhaseObserve || issue.CommandID != input.CommandID || issue.Failure.Message == "" {
				t.Fatal(issue)
			}
			if !session.Info().Uncertain {
				t.Fatal("failed observation claimed certainty")
			}
			next := input
			next.CommandID = "next"
			if _, err := session.Submit(ctx, next); !errors.Is(err, engine.ErrUncertain) {
				t.Fatal("uncertain session accepted more input", err)
			}
			proof, err := session.Interrupt(ctx, input.Execution.ActivityID)
			if err != nil || !proof.ConfirmsStop() {
				t.Fatal("uncertain native resources were not released", proof, err)
			}
			for update := range session.Updates() {
				if update.Result != nil {
					t.Fatalf("stop became a model result: %+v", update.Result)
				}
			}
		})
	}
}

func TestFailedWaitRecoversWithLaterNativeTerminal(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	session, _ := outputFixture(t, ctx, "wait-recovers")
	var observedIssue bool
	for {
		select {
		case update, open := <-session.Updates():
			if !open {
				t.Fatal("stream closed before observation recovered")
			}
			if update.Issue != nil {
				observedIssue = update.Issue.Failure.Code == "native_wait_failed"
			}
			if update.Result != nil {
				if !observedIssue || update.Result.State != p.Completed || update.Result.Output != "recovered answer" || session.Info().Uncertain {
					t.Fatal(observedIssue, update.Result, session.Info())
				}
				return
			}
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
}

func TestLateSDKWaitCannotCompleteAnotherActivity(t *testing.T) {
	nativeInput, clientInput := io.Pipe()
	clientOutput, nativeOutput := io.Pipe()
	defer nativeInput.Close()
	defer clientInput.Close()
	defer nativeOutput.Close()
	old := &p.Input{CommandID: "old"}
	current := &p.Input{CommandID: "current"}
	session := &Session{nativeID: "native", active: old, terminal: &nativeTerminal{reason: "completed"}, updates: make(chan engine.Update, 1)}
	session.rpc = newRPC(clientInput, clientOutput, strings.NewReader(""), session.onEvent)
	done := make(chan struct{})
	go func() {
		session.wait(old, nil)
		close(done)
	}()
	var request struct{ ID int }
	if err := json.NewDecoder(nativeInput).Decode(&request); err != nil {
		t.Fatal(err)
	}
	session.mu.Lock()
	session.active = current
	session.mu.Unlock()
	if err := json.NewEncoder(nativeOutput).Encode(map[string]any{"id": request.ID, "result": map[string]any{}}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("wait did not return")
	}
	if session.active != current || session.seq != 0 {
		t.Fatal("late wait changed the current activity")
	}
	select {
	case update := <-session.updates:
		t.Fatalf("late wait emitted a fact for the current activity: %+v", update)
	default:
	}
}

func TestLatePromptReceiptConfirmsTheOriginalInput(t *testing.T) {
	nativeInput, clientInput := io.Pipe()
	clientOutput, nativeOutput := io.Pipe()
	defer nativeInput.Close()
	defer clientInput.Close()
	defer nativeOutput.Close()
	info := engine.SessionInfo{SessionID: "logical", InstanceID: "instance"}
	session := &Session{nativeID: "native", info: info, updates: make(chan engine.Update, 8), commands: map[string]p.Receipt{}, fingerprints: map[string]string{}}
	session.setHandle("history")
	session.rpc = newRPC(clientInput, clientOutput, strings.NewReader(""), session.onEvent)
	input := p.Input{CommandID: "command", Execution: p.Execution{ProjectID: "p", RunID: "r", AgentID: "a", NodeID: "n", SessionID: "logical", ActivityID: "turn"}, InstanceID: info.InstanceID, Text: "prompt"}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	submitted := make(chan p.Receipt, 1)
	go func() {
		receipt, _ := session.Submit(ctx, input)
		submitted <- receipt
	}()
	var request struct {
		ID     int
		Method string
	}
	if err := json.NewDecoder(nativeInput).Decode(&request); err != nil || request.Method != "session/prompt" {
		t.Fatal(request, err)
	}
	cancel()
	select {
	case receipt := <-submitted:
		if receipt.Admission != p.Unknown || receipt.Failure == nil || !strings.Contains(receipt.Failure.Message, "context canceled") {
			t.Fatal(receipt)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("submit did not report the missing receipt")
	}
	if err := json.NewEncoder(nativeOutput).Encode(map[string]any{"id": request.ID, "result": map[string]string{"messageId": "native-message"}}); err != nil {
		t.Fatal(err)
	}
	deadline := time.After(3 * time.Second)
	for {
		select {
		case update := <-session.Updates():
			if receipt := update.Receipt; receipt != nil {
				if receipt.Admission != p.Accepted || receipt.CommandID != input.CommandID || receipt.Execution != input.Execution || receipt.NativeMessageID != "native-message" {
					t.Fatal(receipt)
				}
				return
			}
		case <-deadline:
			t.Fatal("late positive receipt was discarded")
		}
	}
}

func outputFixture(t *testing.T, ctx context.Context, text string) (*Session, p.Input) {
	t.Helper()
	directory := t.TempDir()
	driver := &Driver{Options: Options{Command: []string{os.Args[0], "-test.run=TestSDKFixture", "--", "--sdk-fixture", directory}, Home: directory}}
	opened, err := driver.Create(ctx, engine.OpenOptions{SessionID: "output", Config: p.SessionConfig{EngineID: "dsh", Cwd: directory}})
	if err != nil {
		t.Fatal(err)
	}
	session := opened.(*Session)
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		session.Close(cleanup)
	})
	input := p.Input{CommandID: text, Execution: p.Execution{ProjectID: "p", RunID: text, AgentID: "a", NodeID: "n", SessionID: "output", ActivityID: text}, InstanceID: session.Info().InstanceID, Text: text}
	if receipt, err := session.Submit(ctx, input); err != nil || receipt.Admission != p.Accepted {
		t.Fatal(receipt, err)
	}
	return session, input
}
