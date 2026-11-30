package fake_test

import (
	"errors"
	"strings"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter"
	backend "github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/driver"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/fake"
)

func scriptedResult(t *testing.T, session backend.Session) (*p.Result, []p.Event) {
	t.Helper()
	timer := time.NewTimer(3 * time.Second)
	defer timer.Stop()
	events := []p.Event{}
	for {
		select {
		case update, open := <-session.Updates():
			if !open {
				t.Fatal("session closed without terminal result")
			}
			if err := update.Validate(); err != nil {
				t.Fatal(err)
			}
			if update.Event != nil {
				events = append(events, *update.Event)
			}
			if update.Result != nil {
				return update.Result, events
			}
		case <-timer.C:
			t.Fatal("scripted activity did not end")
		}
	}
}

func scriptedInput(session backend.Session, commandID string) p.Input {
	return p.Input{CommandID: commandID, InstanceID: session.Info().InstanceID, Text: "只处理当前 Thread 的协作内容。", Execution: p.Execution{ProjectID: "project", RunID: commandID, AgentID: "thread_agent-anna", SessionID: session.Info().SessionID, ActivityID: commandID}}
}

func TestScriptedThreadModelsAndNativeResume(t *testing.T) {
	for _, model := range []string{"", "test/slow", "test/fail-once"} {
		t.Run(model, func(t *testing.T) {
			driver := fake.NewScripted()
			configuration := options("logical-session")
			configuration.Config.Model = model
			session, err := driver.Create(ctx, configuration)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { session.Close(ctx) })
			in := scriptedInput(session, "first")
			startedAt := time.Now()
			if receipt, err := session.Submit(ctx, in); err != nil || receipt.Admission != p.Accepted {
				t.Fatal(receipt, err)
			}
			result, events := scriptedResult(t, session)
			if len(events) != 2 || events[0].Kind != p.SessionOpened || events[1].Kind != p.ActivityStarted || events[0].Handle == nil || events[0].Handle.NativeID != result.Handle.NativeID || events[0].Seq >= events[1].Seq || events[1].Seq >= result.Seq {
				t.Fatal("native opening and execution do not share a causal sequence", events, result)
			}
			if model != "" && time.Since(startedAt) < 700*time.Millisecond {
				t.Fatal("controlled slow model completed before its observation window")
			}
			if model == "test/fail-once" {
				if result.State != p.Failed || result.Failure == nil || result.Output != "" {
					t.Fatal("fail-once did not report an execution failure", result)
				}
			} else if result.State != p.Completed || !strings.Contains(result.Output, "Thread") {
				t.Fatal("default fake did not produce ordinary Thread text", result)
			}
			handle, instance := *result.Handle, session.Info().InstanceID
			if proof, err := session.Close(ctx); err != nil || !proof.ConfirmsStop() {
				t.Fatal(proof, err)
			}
			if model != "test/fail-once" {
				return
			}
			session, err = driver.Resume(ctx, handle, configuration)
			if err != nil || session.Info().Handle.NativeID != handle.NativeID || session.Info().InstanceID == instance {
				t.Fatal("resume replaced native history or reused a released instance", session, err)
			}
			if _, err := session.Submit(ctx, scriptedInput(session, "next")); err != nil {
				t.Fatal(err)
			}
			second, _ := scriptedResult(t, session)
			if second.State != p.Completed || second.Handle.NativeID != handle.NativeID {
				t.Fatal("failed input could not continue in its original native session", second)
			}
		})
	}
}

func TestScriptedWaitOnlyEndsOnExplicitStopAndMissingHistoryHasNoProcess(t *testing.T) {
	driver := fake.NewScripted()
	configuration := options("wait-session")
	configuration.Config.Model = "test/wait"
	session, err := driver.Create(ctx, configuration)
	if err != nil {
		t.Fatal(err)
	}
	in := scriptedInput(session, "wait")
	if _, err := session.Submit(ctx, in); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		select {
		case update := <-session.Updates():
			if update.Event == nil {
				t.Fatal("wait completed without explicit stop", update)
			}
		case <-time.After(time.Second):
			t.Fatal("wait never started")
		}
	}
	select {
	case update := <-session.Updates():
		t.Fatal("wait unexpectedly emitted a terminal result", update)
	case <-time.After(50 * time.Millisecond):
	}
	if _, err := session.Close(ctx); err != nil {
		t.Fatal(err)
	}
	result, _ := scriptedResult(t, session)
	if result.State != p.Cancelled || result.Stop == nil || !result.Stop.ConfirmsStop() {
		t.Fatal(result)
	}
	_, err = fake.NewScripted().Resume(ctx, *result.Handle, configuration)
	var opened *backend.OpenError
	if !errors.Is(err, adapter.ErrResumeRejected) || !errors.As(err, &opened) || opened.Stop == nil || !opened.Stop.ConfirmsStop() || opened.InstanceID != "" {
		t.Fatal("missing in-memory history did not preserve known absence of a runtime", opened, err)
	}
}
