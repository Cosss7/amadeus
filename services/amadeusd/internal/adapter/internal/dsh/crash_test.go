package dsh

import (
	"context"
	"os"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	backend "github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/driver"
)

func TestNativeExitProvesReleaseWithoutInventingResult(t *testing.T) {
	for _, test := range []struct {
		text      string
		admission p.Admission
	}{
		{"crash", p.Accepted},
		{"unknown-and-exit", p.Unknown},
	} {
		t.Run(test.text, func(t *testing.T) {
			directory := t.TempDir()
			driver := &Driver{Options: Options{Command: []string{os.Args[0], "-test.run=TestSDKFixture", "--", "--sdk-fixture", directory}, Home: directory}}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			session, err := driver.Create(ctx, backend.OpenOptions{SessionID: "logical", Config: p.SessionConfig{EngineID: "dsh", Cwd: directory}})
			if err != nil {
				t.Fatal(err)
			}
			defer session.Close(ctx)
			input := p.Input{CommandID: "command", Execution: p.Execution{ProjectID: "p", RunID: "r", AgentID: "a", SessionID: "logical", ActivityID: "activity"}, InstanceID: session.Info().InstanceID, Text: test.text}
			receipt, err := session.Submit(ctx, input)
			if err != nil || receipt.Admission != test.admission {
				t.Fatal(receipt, err)
			}
			for {
				select {
				case update, open := <-session.Updates():
					if !open || update.Result != nil {
						t.Fatalf("exit discarded release or invented a model result: %+v", update)
					}
					if update.Issue != nil && update.Issue.Stop.ConfirmsRelease(true) {
						if update.Issue.CommandID != input.CommandID || update.Issue.Failure.Code != "engine_exited" {
							t.Fatal(update.Issue)
						}
						return
					}
				case <-ctx.Done():
					t.Fatal(ctx.Err())
				}
			}
		})
	}
}
