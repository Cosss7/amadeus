package fake_test

import (
	"strings"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
	backend "github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/driver"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/fake"
)

func completeScriptedRound(t *testing.T, session backend.Session, input p.Input) *p.Result {
	t.Helper()
	t.Cleanup(func() { session.Close(ctx) })
	if receipt, err := session.Submit(ctx, input); err != nil || receipt.Admission != p.Accepted {
		t.Fatal(receipt, err)
	}
	result, _ := scriptedResult(t, session)
	if result.State != p.Completed || result.Failure != nil || result.Handle == nil {
		t.Fatal("publication fixture failed its native execution instead of producing a final reply", result)
	}
	if proof, err := session.Close(ctx); err != nil || !proof.ConfirmsStop() {
		t.Fatal(proof, err)
	}
	return result
}

func TestFinalReplyCorrectionKeepsNativeHistoryAcrossThreeInstances(t *testing.T) {
	driver := fake.NewScripted()
	configuration := options("correcting-session")
	configuration.Config.Model = "test/correct-twice"
	session, err := driver.Create(ctx, configuration)
	if err != nil {
		t.Fatal(err)
	}
	native := session.Info().Handle.NativeID
	instances := map[string]bool{}
	for round, expectedMentions := range []int{1, 2, 0} {
		instance := session.Info().InstanceID
		if instances[instance] {
			t.Fatal("resume reused a released runtime instance", instance)
		}
		instances[instance] = true
		input := scriptedInput(session, []string{"first", "feedback-1", "feedback-2"}[round])
		if round > 0 {
			input.Text = "最终回复发布被拒绝，请按相同规则修正后再次回复。"
		}
		result := completeScriptedRound(t, session, input)
		if result.Handle.NativeID != native || strings.Count(result.Output, "@") != expectedMentions {
			t.Fatal("correction changed native history or failed its output scenario", round, result)
		}
		if round < 2 {
			session, err = driver.Resume(ctx, *result.Handle, configuration)
			if err != nil {
				t.Fatal(err)
			}
		}
	}
	if history := driver.History(native); len(history) != 6 || history[2] != history[4] {
		t.Fatal("distinct feedback inputs were lost or outputs were counted as turns", history)
	}
}

func TestFinalReplyHandoffReturnsToOriginalNativeSessionWithoutLooping(t *testing.T) {
	driver := fake.NewScripted()
	sourceConfiguration := options("source-session")
	sourceConfiguration.Config.Model = "test/handoff/helper"
	source, err := driver.Create(ctx, sourceConfiguration)
	if err != nil {
		t.Fatal(err)
	}
	sourceInstance := source.Info().InstanceID
	first := completeScriptedRound(t, source, scriptedInput(source, "source-first"))
	if !strings.HasPrefix(first.Output, "@helper ") || strings.Count(first.Output, "@") != 1 {
		t.Fatal("source did not invite one registered target", first)
	}
	helperConfiguration := options("helper-session")
	helperConfiguration.Config.Model = "test/handoff-author"
	helper, err := driver.Create(ctx, helperConfiguration)
	if err != nil {
		t.Fatal(err)
	}
	input := scriptedInput(helper, "helper-first")
	input.Text = `<execution_context>{"mentionTargets":[{"kind":"thread_agent","name":"runner-anna"}]}</execution_context>
<trigger_post id="handoff" author="runner-anna">请接续当前 Thread 的工作。</trigger_post>`
	second := completeScriptedRound(t, helper, input)
	if !strings.HasPrefix(second.Output, "@runner-anna ") || strings.Count(second.Output, "@") != 1 || second.Handle.NativeID == first.Handle.NativeID {
		t.Fatal("helper failed to address the source ThreadAgent or reused its history", second)
	}
	source, err = driver.Resume(ctx, *first.Handle, sourceConfiguration)
	if err != nil {
		t.Fatal(err)
	}
	if source.Info().InstanceID == sourceInstance {
		t.Fatal("source runtime was not released between rounds")
	}
	last := completeScriptedRound(t, source, scriptedInput(source, "source-continued"))
	if last.Handle.NativeID != first.Handle.NativeID || strings.Contains(last.Output, "@") {
		t.Fatal("handoff did not return to original history or created another handoff loop", last)
	}
}

func TestHandoffAuthorDoesNotAddressUserOrGuessMalformedBackground(t *testing.T) {
	for _, body := range []string{
		`<execution_context>{"mentionTargets":[{"kind":"user","name":"你"}]}</execution_context>
<trigger_post id="handoff" author="你">请处理这项工作。</trigger_post>`,
		"ordinary text",
	} {
		driver := fake.NewScripted()
		configuration := options("helper-session")
		configuration.Config.Model = "test/handoff-author"
		session, err := driver.Create(ctx, configuration)
		if err != nil {
			t.Fatal(err)
		}
		input := scriptedInput(session, "first")
		input.Text = body
		result := completeScriptedRound(t, session, input)
		if strings.Contains(result.Output, "@") {
			t.Fatal("helper invented a ThreadAgent from a non-Agent author", result)
		}
	}
}

func TestCorrectionScenarioCountsRealInputsWhenPreviousRoundWasCancelled(t *testing.T) {
	driver := fake.NewScripted()
	configuration := options("cancelled-first-session")
	configuration.Config.Model = "test/correct-twice"
	session, err := driver.Create(ctx, configuration)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { session.Close(ctx) })
	input := scriptedInput(session, "cancelled-first")
	if _, err := session.Submit(ctx, input); err != nil {
		t.Fatal(err)
	}
	if proof, err := session.Close(ctx); err != nil || !proof.ConfirmsStop() {
		t.Fatal(proof, err)
	}
	first, _ := scriptedResult(t, session)
	if first.State != p.Cancelled || len(driver.History(first.Handle.NativeID)) != 1 {
		t.Fatal("cancelled fixture unexpectedly recorded assistant output", first)
	}
	session, err = driver.Resume(ctx, *first.Handle, configuration)
	if err != nil {
		t.Fatal(err)
	}
	second := completeScriptedRound(t, session, scriptedInput(session, "next-input"))
	if strings.Count(second.Output, "@") != 2 || second.Handle.NativeID != first.Handle.NativeID {
		t.Fatal("missing output caused the same input turn to be counted again", second)
	}
}
