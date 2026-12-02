package fake_test

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter"
	backend "github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/driver"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/fake"
)

func TestMain(m *testing.M) {
	// A test-only real helper process whose stdout stays pending, like a CLI
	// awaiting a publication decision that has yet to arrive.
	if len(os.Args) > 1 && os.Args[1] == "post" && os.Getenv("AMADEUS_TEST_PENDING_POST") != "" {
		if os.WriteFile(os.Getenv("AMADEUS_TEST_PENDING_POST"), []byte("helper-started"), 0600) != nil {
			os.Exit(3)
		}
		for {
			time.Sleep(time.Second)
		}
	}
	os.Exit(m.Run())
}

func TestScriptedPostHelperExitsBeforeTurnStopAndSessionCanContinue(t *testing.T) {
	for _, model := range []string{"test/post-retry", "test/post-collaboration/post-helper"} {
		t.Run(model, func(t *testing.T) {
			directory := t.TempDir()
			marker := filepath.Join(directory, "pending-cli")
			driver := fake.NewScripted()
			ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
			defer cancel()
			session, err := driver.Create(ctx, adapter.OpenOptions{SessionID: "scripted", Config: p.SessionConfig{DriverID: "fake", Cwd: directory, Model: model}, ToolEnvironment: map[string]string{"AMADEUS_POST_COMMAND": os.Args[0], "AMADEUS_TEST_PENDING_POST": marker}})
			if err != nil {
				t.Fatal(err)
			}
			defer session.Close(ctx)
			input := p.Input{CommandID: "first", Execution: p.Execution{ProjectID: "p", RunID: "r", AgentID: "a", SessionID: "scripted", ActivityID: "first"}, InstanceID: session.Info().InstanceID, Text: "first"}
			if _, err := session.Submit(ctx, input); err != nil {
				t.Fatal(err)
			}
			for {
				if _, err := os.Stat(marker); err == nil {
					break
				}
				select {
				case <-ctx.Done():
					t.Fatal(ctx.Err())
				case <-time.After(10 * time.Millisecond):
				}
			}
			proof, err := session.(backend.Interrupter).Interrupt(ctx, "first")
			if err != nil || !proof.ConfirmsStop() || !proof.SessionUsable || proof.Workload != p.ExitExited {
				t.Fatal(proof, err)
			}
			result, _ := scriptedResult(t, session)
			if result.State != p.Cancelled || result.Stop.Workload != p.ExitExited {
				t.Fatal("helper cancellation fabricated another result", result)
			}
			input.CommandID = "second"
			input.Execution.RunID = "second-run"
			input.Execution.ActivityID = "second"
			if _, err := session.Submit(ctx, input); err != nil {
				t.Fatal(err)
			}
			result, _ = scriptedResult(t, session)
			if result.State != p.Completed || result.Handle.NativeID != session.Info().Handle.NativeID {
				t.Fatal("turn cancellation lost the session", result)
			}
		})
	}
}
