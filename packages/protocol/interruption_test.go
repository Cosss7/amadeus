package protocol_test

import (
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func TestSessionNotCreatedRequiresExplicitContradictionFreeEvidence(t *testing.T) {
	base := p.Result{Execution: p.Execution{ProjectID: "p", RunID: "r", AgentID: "a", NodeID: "n", SessionID: "s", ActivityID: "t"}, InstanceID: "admission", CommandID: "dispatch", Seq: 1, OccurredAt: time.Now(), State: p.Cancelled, SessionNotCreated: true, Stop: &p.StopEvidence{Mode: p.InterruptNone, ActivityStopped: true, Root: p.ExitNotApplicable, Workload: p.ExitNotApplicable}}
	if _, err := p.Encode("fact", base); err != nil {
		t.Fatal(err)
	}
	for name, change := range map[string]func(*p.Result){
		"completed":         func(r *p.Result) { r.State = p.Completed },
		"handle":            func(r *p.Result) { r.Handle = &p.SessionHandle{EngineID: "fake", SessionID: "s", NativeID: "native"} },
		"output":            func(r *p.Result) { r.Output = "model replied" },
		"missing proof":     func(r *p.Result) { r.Stop = nil },
		"unproven workload": func(r *p.Result) { r.Stop.Workload = p.ExitUnproven },
		"process existed":   func(r *p.Result) { r.Stop.Mode = p.InterruptProcess; r.Stop.Root = p.ExitExited },
		"usable session":    func(r *p.Result) { r.Stop.SessionUsable = true },
	} {
		t.Run(name, func(t *testing.T) {
			value := base
			proof := *base.Stop
			value.Stop = &proof
			change(&value)
			if value.Validate() == nil {
				t.Fatal("contradictory absence proof accepted", value)
			}
		})
	}
}
