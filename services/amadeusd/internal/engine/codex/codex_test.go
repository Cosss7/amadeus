package codex

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/packages/startup"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
)

func TestNewPrefersFirstCodexEntryUnlessExplicitlyConfigured(t *testing.T) {
	name := "codex"
	if os.PathSeparator == '\\' {
		name = "codex.cmd"
		t.Setenv("PATHEXT", ".COM;.EXE;.BAT;.CMD")
	}
	first, second := t.TempDir(), t.TempDir()
	for _, dir := range []string{first, second} {
		if err := os.WriteFile(filepath.Join(dir, name), nil, 0700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", first+string(os.PathListSeparator)+second)
	t.Setenv("CODEX_HOME", "")
	source := startup.EngineSource{FileDir: second}
	command := func(raw json.RawMessage) []string {
		t.Helper()
		driver, err := New(raw, source)
		if err != nil {
			t.Fatal(err)
		}
		return driver.(*Driver).options.Command
	}
	if got := command(nil); !slices.Equal(got, []string{filepath.Join(first, name), "app-server"}) {
		t.Fatalf("discovered command: %q", got)
	}
	raw, err := json.Marshal(Options{Command: []string{"./" + name, "custom-argument"}})
	if err != nil {
		t.Fatal(err)
	}
	if got := command(raw); !slices.Equal(got, []string{filepath.Join(second, name), "custom-argument"}) {
		t.Fatalf("explicit command: %q", got)
	}
	source.DisableDiscovery = true
	if got := command(nil); len(got) != 0 {
		t.Fatalf("offline command: %q", got)
	}
}

func TestDisconnectedTurnKeepsItsAdmissionEvidence(t *testing.T) {
	for _, check := range []struct {
		mode      string
		admission p.Admission
	}{{"unconfirmed", p.Unknown}, {"malformed", p.Unknown}, {"accepted", p.Accepted}} {
		t.Run(check.mode, func(t *testing.T) {
			s, ctx := openTestSession(t, check.mode, nil)
			receipt, err := s.Submit(ctx, testInput(s))
			if err != nil {
				t.Fatal(err)
			}
			if err := receipt.Validate(); err != nil || receipt.Admission != check.admission {
				t.Fatalf("receipt = %+v, validation = %v", receipt, err)
			}
			var issue *p.ExecutionIssue
			for _, update := range readUpdates(t, s, ctx) {
				if update.Result != nil {
					t.Fatalf("disconnection gave an invented result: %+v", update.Result)
				}
				if update.Issue != nil {
					issue = update.Issue
				}
			}
			if issue == nil || !issue.Stop.ConfirmsRelease(true) || !strings.Contains(issue.Failure.Message, "test app-server withheld completion") {
				t.Fatalf("missing observation error and process release: %+v", issue)
			}
		})
	}
}

func TestLateAcceptancePublishesOnlyTheFinalAnswer(t *testing.T) {
	for _, check := range []struct{ mode, output string }{
		{"late", "The final answer."},
		{"unphased", "The unphased answer."},
	} {
		t.Run(check.mode, func(t *testing.T) {
			release := filepath.Join(t.TempDir(), "release")
			s, ctx := openTestSession(t, check.mode, map[string]string{"AMADEUS_CODEX_TEST_RELEASE": release})
			submit, cancel := context.WithTimeout(ctx, 150*time.Millisecond)
			defer cancel()
			receipt, err := s.Submit(submit, testInput(s))
			if err != nil || receipt.Admission != p.Unknown {
				t.Fatalf("submission before release = %+v, %v", receipt, err)
			}
			if err := os.WriteFile(release, nil, 0600); err != nil {
				t.Fatal(err)
			}
			updates := readUpdates(t, s, ctx)
			if len(updates) != 2 || updates[0].Receipt == nil || updates[0].Receipt.Admission != p.Accepted {
				t.Fatalf("expected late acceptance before result, got %+v", updates)
			}
			result := updates[1].Result
			if result == nil || result.State != p.Completed || result.Output != check.output || result.Stop != nil {
				t.Fatalf("unexpected completed run: %+v", result)
			}
		})
	}
}

func TestInterruptWaitsForOwnedWorkloadRelease(t *testing.T) {
	s, ctx := openTestSession(t, "interrupt", nil)
	input := testInput(s)
	receipt, err := s.Submit(ctx, input)
	if err != nil || receipt.Admission != p.Accepted {
		t.Fatalf("submission = %+v, %v", receipt, err)
	}
	proof, err := s.(engine.Interrupter).Interrupt(ctx, input.Execution.ActivityID)
	if err != nil || !proof.ConfirmsRelease(true) {
		t.Fatalf("interrupt proof = %+v, %v", proof, err)
	}
	updates := readUpdates(t, s, ctx)
	if len(updates) != 2 || updates[1].Result == nil {
		t.Fatalf("expected accepted and cancelled facts, got %+v", updates)
	}
	if result := updates[1].Result; result.State != p.Cancelled || !result.Stop.ConfirmsRelease(true) {
		t.Fatalf("cancelled turn lacks owned workload release: %+v", result)
	}
}

func openTestSession(t *testing.T, mode string, env map[string]string) (engine.Session, context.Context) {
	t.Helper()
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	d := &Driver{options: Options{Command: []string{program, "-test.run=^TestCodexProtocolFixture$"}, Home: dir}}
	if env == nil {
		env = make(map[string]string)
	}
	env["AMADEUS_CODEX_TEST_MODE"] = mode
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	t.Cleanup(cancel)
	s, err := d.Create(ctx, engine.OpenOptions{
		SessionID: "logical", Config: p.SessionConfig{EngineID: "codex", Cwd: dir}, ToolEnvironment: env,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		s.Close(cleanup)
	})
	return s, ctx
}

func testInput(s engine.Session) p.Input {
	return p.Input{
		CommandID: "input", InstanceID: s.Info().InstanceID, Text: "Work on the test fixture.",
		Execution: p.Execution{ProjectID: "project", RunID: "run", AgentID: "agent", SessionID: "logical", ActivityID: "activity"},
	}
}

func readUpdates(t *testing.T, s engine.Session, ctx context.Context) []engine.Update {
	t.Helper()
	var updates []engine.Update
	for {
		select {
		case update, open := <-s.Updates():
			if !open {
				return updates
			}
			if err := update.Validate(); err != nil {
				t.Fatal(err)
			}
			updates = append(updates, update)
		case <-ctx.Done():
			t.Fatal("Codex protocol fixture did not close its update stream")
		}
	}
}

// This subprocess fixture exercises both pipes and the actual OS process scope.
func TestCodexProtocolFixture(t *testing.T) {
	mode := os.Getenv("AMADEUS_CODEX_TEST_MODE")
	if mode == "" {
		return
	}
	in := bufio.NewScanner(os.Stdin)
	out := json.NewEncoder(os.Stdout)
	emit := func(v any) {
		if err := out.Encode(v); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	}
	for in.Scan() {
		var request rpcInput
		if err := json.Unmarshal(in.Bytes(), &request); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		reply := func(result any) { emit(map[string]any{"id": request.ID, "result": result}) }
		turnEvent := func(method, status string) {
			emit(map[string]any{"method": method, "params": map[string]any{"threadId": "history", "turn": turn{ID: "turn", Status: status}}})
		}
		switch request.Method {
		case "initialize":
			reply(map[string]any{})
		case "thread/start":
			reply(map[string]any{"thread": map[string]string{"id": "history"}})
		case "turn/start":
			switch mode {
			case "unconfirmed":
				emit(map[string]any{"id": request.ID, "error": rpcError{Code: -32000, Message: "ambiguous reply"}})
			case "malformed":
				reply(map[string]any{"turn": map[string]string{"id": "turn"}})
			case "accepted":
				turnEvent("turn/started", "inProgress")
			case "late", "unphased":
				deadline := time.Now().Add(3 * time.Second)
				for {
					if _, err := os.Stat(os.Getenv("AMADEUS_CODEX_TEST_RELEASE")); err == nil {
						break
					}
					if time.Now().After(deadline) {
						os.Exit(1)
					}
					time.Sleep(10 * time.Millisecond)
				}
				reply(map[string]any{"turn": turn{ID: "turn", Status: "inProgress"}})
				for _, message := range []struct{ thread, phase, text string }{
					{"history", "commentary", "Progress update."},
					{"different thread", "final_answer", "A reply to a different thread."},
					{"history", "final_answer", "The final answer."},
					{"history", "", "The unphased answer."},
					{"history", "commentary", "More progress."},
					{"history", "partial_answer", "A partial answer."},
				} {
					if mode == "unphased" && message.thread == "history" && message.phase == "final_answer" {
						continue
					}
					emit(map[string]any{"method": "item/completed", "params": map[string]any{
						"threadId": message.thread, "turnId": "turn",
						"item": map[string]string{"type": "agentMessage", "phase": message.phase, "text": message.text},
					}})
				}
				turnEvent("turn/completed", "completed")
				os.Exit(0)
			case "interrupt":
				reply(map[string]any{"turn": turn{ID: "turn", Status: "inProgress"}})
				continue
			}
			fmt.Fprintln(os.Stderr, "test app-server withheld completion")
			os.Exit(0)
		case "turn/interrupt":
			reply(map[string]any{})
			turnEvent("turn/completed", "interrupted")
		}
	}
	os.Exit(0)
}
