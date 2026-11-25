package project

import (
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func TestBeforeConstructionRefusalsReleaseReservationAndPermitFirstNativeStart(t *testing.T) {
	for _, code := range []string{"capacity", "node_shutdown", "workspace_unavailable", "local_policy", "tool_environment", "engine_not_opened"} {
		t.Run(code, func(t *testing.T) {
			ctx := testUserContext()
			s := testStore(t, ":memory:")
			project, registration := executionProject(t, s)
			detail := executionThread(t, s, project, "first")
			run := claim(t, s, registration)
			sent(t, s, run)
			accept(t, s, "before-construction", p.Receipt{Execution: run.Dispatch.Execution, CommandID: run.Dispatch.CommandID, Admission: p.Rejected, Failure: &p.Failure{Code: code, Message: "native construction was not entered"}})
			stored, err := s.Run(ctx, run.ID)
			if err != nil {
				t.Fatal(err)
			}
			session, err := s.Session(ctx, run.Dispatch.Execution.SessionID)
			if err != nil {
				t.Fatal(err)
			}
			if stored.NodeHeld || stored.ThreadHeld || session.MayExist || session.Handle != nil || session.LastPostSequence != 0 || stored.NativeObserved || stored.InputAccepted {
				t.Fatalf("before-construction refusal retained an uncreated native reservation: nodeHeld=%t threadHeld=%t mayExist=%t handle=%v cursor=%d", stored.NodeHeld, stored.ThreadHeld, session.MayExist, session.Handle, session.LastPostSequence)
			}
			automatic := code == "capacity" || code == "node_shutdown"
			if stored.Retryable != automatic {
				t.Fatal("first-start recovery changed automatic requeue policy", stored.Retryable, code)
			}
			if !automatic {
				_, err = s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "continue", Mention: threadAgentMention(detail.ThreadAgents[0].ID), Body: "环境已恢复，请首次开始。"})
				if err != nil {
					t.Fatal(err)
				}
			}
			next := claim(t, s, registration)
			if next.Dispatch.Execution.SessionID != run.Dispatch.Execution.SessionID || next.Dispatch.Execution.AgentID != run.Dispatch.Execution.AgentID || next.Dispatch.Resume != nil || next.BackgroundFrom != 1 {
				t.Fatal("first-start retry replaced the original Thread Agent or native binding", next)
			}
		})
	}
}

func TestBeforeConstructionRefusalReleasesOnlyThisAttemptWhenNativeHistoryExists(t *testing.T) {
	for _, code := range []string{"tool_environment", "engine_not_opened"} {
		t.Run(code, func(t *testing.T) {
			ctx := testUserContext()
			s := testStore(t, ":memory:")
			project, registration := executionProject(t, s)
			detail := executionThread(t, s, project, "first")
			first := claim(t, s, registration)
			sent(t, s, first)
			result := terminal(first, 1, p.Completed)
			result.Handle = &p.SessionHandle{EngineID: "fake", SessionID: first.Dispatch.Execution.SessionID, NativeID: "original-native"}
			result.Stop = provenStop()
			accept(t, s, "first-completed", result)
			_, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "resume", Mention: threadAgentMention(detail.ThreadAgents[0].ID), Body: "继续原会话。"})
			if err != nil {
				t.Fatal(err)
			}
			run := claim(t, s, registration)
			if run.Dispatch.Resume == nil || !run.SessionMayExistBefore {
				t.Fatal("resume did not retain the native-history evidence")
			}
			sent(t, s, run)
			accept(t, s, "refused-before-resume", p.Receipt{Execution: run.Dispatch.Execution, CommandID: run.Dispatch.CommandID, Admission: p.Rejected, Failure: &p.Failure{Code: code, Message: "resume was not entered"}})
			stored, _ := s.Run(ctx, run.ID)
			session, _ := s.Session(ctx, run.Dispatch.Execution.SessionID)
			if stored.NodeHeld || stored.ThreadHeld || stored.Retryable || !session.MayExist || session.Handle == nil || session.Handle.NativeID != "original-native" || session.LastPostSequence != first.BackgroundThrough {
				t.Fatal("a refused resume lost existing history or retained this attempt's capacity", stored.NodeHeld, stored.ThreadHeld, session)
			}
			_, err = s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "retry-resume", Mention: threadAgentMention(detail.ThreadAgents[0].ID), Body: "环境已恢复，接续原会话。"})
			if err != nil {
				t.Fatal(err)
			}
			next := claim(t, s, registration)
			if next.Dispatch.Resume == nil || next.Dispatch.Resume.NativeID != "original-native" || next.Dispatch.Execution.SessionID != first.Dispatch.Execution.SessionID {
				t.Fatal("retry replaced established native history")
			}
		})
	}
}

func TestBeforeConstructionRefusalDoesNotEraseOlderNativeFactsThatArrivedLate(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	old := claim(t, s, registration)
	sent(t, s, old)
	accept(t, s, "old-capacity", p.Receipt{Execution: old.Dispatch.Execution, CommandID: old.Dispatch.CommandID, Admission: p.Rejected, Failure: &p.Failure{Code: "capacity", Message: "capacity unavailable"}})
	current := claim(t, s, registration)
	if current.SessionMayExistBefore {
		t.Fatal("test must start before older native evidence is known")
	}
	sent(t, s, current)
	accept(t, s, "late-native-opened", event(old, 1, p.SessionOpened))
	accept(t, s, "current-before-open", p.Receipt{Execution: current.Dispatch.Execution, CommandID: current.Dispatch.CommandID, Admission: p.Rejected, Failure: &p.Failure{Code: "tool_environment", Message: "tool invocation configuration unavailable"}})
	stored, _ := s.Run(ctx, current.ID)
	session, _ := s.Session(ctx, current.Dispatch.Execution.SessionID)
	if stored.NodeHeld || stored.ThreadHeld || !session.MayExist || session.Handle != nil {
		t.Fatal("latest refusal erased an older native observation", stored.NodeHeld, stored.ThreadHeld, session)
	}
	_, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "retry", Mention: threadAgentMention(detail.ThreadAgents[0].ID), Body: "请继续。"})
	if err != nil {
		t.Fatal(err)
	}
	next, err := s.ClaimNextRun(ctx, registration)
	if err != nil || next != nil {
		t.Fatal("unresolved native history was silently replaced by a new session", next, err)
	}
}

func TestBeforeConstructionFailureCodesDoNotOverrideUncertaintyOrNativeEvidence(t *testing.T) {
	for _, native := range []bool{false, true} {
		name := "unknown"
		if native {
			name = "native-observed"
		}
		t.Run(name, func(t *testing.T) {
			ctx := testUserContext()
			s := testStore(t, ":memory:")
			project, registration := executionProject(t, s)
			executionThread(t, s, project, "first")
			run := claim(t, s, registration)
			sent(t, s, run)
			admission := p.Unknown
			if native {
				accept(t, s, "opened-without-handle", event(run, 1, p.SessionOpened))
				admission = p.Rejected
			}
			accept(t, s, "unproven-before-open", p.Receipt{Execution: run.Dispatch.Execution, CommandID: run.Dispatch.CommandID, Admission: admission, Failure: &p.Failure{Code: "engine_not_opened", Message: "the code alone is not absence evidence"}})
			stored, _ := s.Run(ctx, run.ID)
			session, _ := s.Session(ctx, run.Dispatch.Execution.SessionID)
			if !stored.NodeHeld || !stored.ThreadHeld || !session.MayExist || session.Handle != nil {
				t.Fatal("the failure code overrode uncertainty or actual native evidence", stored.NodeHeld, stored.ThreadHeld, session)
			}
		})
	}
}

func TestRejectedFactoryWithStopProofStillRequiresNativeAbsenceEvidence(t *testing.T) {
	ctx := testUserContext()
	s := testStore(t, ":memory:")
	project, registration := executionProject(t, s)
	detail := executionThread(t, s, project, "first")
	run := claim(t, s, registration)
	sent(t, s, run)
	accept(t, s, "factory-failure-without-identity", p.Receipt{
		Execution: run.Dispatch.Execution, CommandID: run.Dispatch.CommandID, Admission: p.Rejected,
		Failure: &p.Failure{Code: "engine_open", Message: "factory entered without reporting native identity"},
		Stop:    &p.StopEvidence{Mode: p.InterruptNone, ActivityStopped: true, Root: p.ExitNotApplicable, Workload: p.ExitNotApplicable},
	})
	stored, _ := s.Run(ctx, run.ID)
	session, _ := s.Session(ctx, run.Dispatch.Execution.SessionID)
	if stored.NodeHeld || stored.ThreadHeld || !session.MayExist || session.Handle != nil || session.LastPostSequence != 0 {
		t.Fatal("a stop proof was mistaken for proof that the native factory never opened", stored.NodeHeld, stored.ThreadHeld, session)
	}
	_, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "retry", Mention: threadAgentMention(detail.ThreadAgents[0].ID), Body: "请继续。"})
	if err != nil {
		t.Fatal(err)
	}
	next, err := s.ClaimNextRun(ctx, registration)
	if err != nil || next != nil {
		t.Fatal("generic rejected factory history was replaced by a fresh session", next, err)
	}
}
