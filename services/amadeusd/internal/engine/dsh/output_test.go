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
			for {
				select {
				case update, ok := <-session.Updates():
					if !ok {
						goto closed
					}
					if update.Result != nil {
						t.Fatalf("unproven wait became a terminal: %+v", update.Result)
					}
				case <-ctx.Done():
					t.Fatal(ctx.Err())
				}
			}
		closed:
			if !session.Info().Uncertain {
				t.Fatal("failed observation claimed certainty")
			}
			if _, err := session.Submit(ctx, input); !errors.Is(err, engine.ErrUncertain) {
				t.Fatal("uncertain session accepted more input", err)
			}
			for _, kind := range []string{"turn/start", "assistant/message", "tool/call", "tool/result", "turn/end"} {
				data, _ := json.Marshal(map[string]any{
					"sessionId": session.nativeID,
					"event": map[string]any{"type": kind, "data": map[string]any{
						"reason":  map[string]any{"kind": "completed"},
						"message": map[string]any{"content": []map[string]any{{"type": "text", "text": "late"}}, "toolCallId": "call"},
						"usage":   map[string]any{"inputTokens": 1, "outputTokens": 1}, "callId": "call", "name": "tool",
					}},
				})
				session.onEvent(data)
			}
			proof, err := session.Interrupt(ctx, input.Execution.ActivityID)
			if err != nil || !proof.ConfirmsStop() {
				t.Fatal("uncertain native resources were not released", proof, err)
			}
			if update, ok := <-session.Updates(); ok {
				t.Fatalf("close invented another fact: %+v", update)
			}
		})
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
		session.wait(old)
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
