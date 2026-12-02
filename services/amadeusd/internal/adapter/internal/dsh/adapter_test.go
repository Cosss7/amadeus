package dsh_test

import (
	"context"
	"errors"
	"os"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter"
	backend "github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/driver"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/dsh"
)

func sdkExecutionAdapter(t *testing.T, driver *dsh.Driver) *adapter.Adapter {
	t.Helper()
	// TestSDKFixture implements the execution RPCs and expects input on stdin.
	executionDriver := struct {
		backend.Driver
		backend.Resumer
	}{Driver: driver, Resumer: driver}
	agentAdapter, err := adapter.NewWithDrivers(t.Context(), executionDriver)
	if err != nil {
		t.Fatal(err)
	}
	return agentAdapter
}

func TestLegacySDKResumeIsNarrowedWithoutCreatingReplacement(t *testing.T) {
	directory := t.TempDir()
	driver := &dsh.Driver{Options: dsh.Options{Command: []string{os.Args[0], "-test.run=TestSDKFixture", "--", "--sdk-fixture", directory, "--old-sdk"}, Home: directory}}
	agentAdapter := sdkExecutionAdapter(t, driver)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	options := adapter.OpenOptions{SessionID: "old", Config: p.SessionConfig{DriverID: "dsh", Cwd: directory}}
	session, err := agentAdapter.Open(ctx, options)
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
	if _, err := agentAdapter.Resume(ctx, *result.Handle, options); !errors.Is(err, adapter.ErrUnsupported) {
		t.Fatal(err)
	}
}
func TestNativeSessionIdentityResumeAndProcessCancel(t *testing.T) {
	directory := t.TempDir()
	driver := &dsh.Driver{Options: dsh.Options{Command: []string{os.Args[0], "-test.run=TestSDKFixture", "--", "--sdk-fixture", directory}, Home: directory}}
	agentAdapter := sdkExecutionAdapter(t, driver)
	options := adapter.OpenOptions{SessionID: "logical-session", Config: p.SessionConfig{DriverID: "dsh", Cwd: directory}}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	session, err := agentAdapter.Open(ctx, options)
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
	resumed, err := agentAdapter.Resume(ctx, handle, options)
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
	proof, err := resumed.StopActivity(ctx, "second")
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
	if _, err := agentAdapter.Resume(ctx, missing, options); err == nil {
		t.Fatal("missing history silently became a new session")
	}
}

func TestConstructorFailureRetainsActualProcessStopEvidence(t *testing.T) {
	directory := t.TempDir()
	driver := &dsh.Driver{Options: dsh.Options{Command: []string{os.Args[0], "-test.run=TestSDKFixture", "--", "--sdk-fixture", directory, "--initialize-fails"}, Home: directory}}
	agentAdapter := sdkExecutionAdapter(t, driver)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, err := agentAdapter.Open(ctx, adapter.OpenOptions{SessionID: "failed-open", Config: p.SessionConfig{DriverID: "dsh", Cwd: directory}})
	var opened *adapter.OpenError
	if !errors.As(err, &opened) || opened.Stop == nil || !opened.Stop.ConfirmsStop() || opened.InstanceID == "" || opened.Handle != nil || opened.Stop.Root != p.ExitExited || opened.Stop.Workload != p.ExitExited {
		t.Fatal("initialization failure discarded observed subprocess cleanup", opened, err)
	}
}
