package protocol_test

import (
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func TestObservationValidatesExecutionEvidence(t *testing.T) {
	execution := execution()
	handle := &p.SessionHandle{EngineID: "fake", SessionID: execution.SessionID, NativeID: "confirmed-native"}
	for _, observation := range []p.Observation{
		{Execution: execution, State: "unknown"},
		{Execution: execution, InstanceID: "instance", State: "unknown", Handle: handle},
	} {
		if err := observation.Validate(); err != nil {
			t.Fatal(observation, err)
		}
	}
	terminal := result()
	otherNode := terminal.Execution
	otherNode.NodeID = "another-node"
	cases := map[string]p.Observation{
		"missing execution":               {State: "unknown"},
		"known sequence without instance": {Execution: execution, LastSeq: 1, State: "unknown"},
		"running without instance":        {Execution: execution, State: "running"},
		"terminal without result":         {Execution: execution, State: "cancelled"},
		"state differs from result":       {Execution: execution, InstanceID: terminal.InstanceID, LastSeq: terminal.Seq, State: "cancelled", Result: &terminal},
		"result identifies another node":  {Execution: otherNode, InstanceID: terminal.InstanceID, LastSeq: terminal.Seq, State: string(terminal.State), Result: &terminal},
		"handle for another session": {Execution: execution, InstanceID: "instance", State: "unknown",
			Handle: &p.SessionHandle{EngineID: "fake", SessionID: "another-session", NativeID: "confirmed-native"}},
	}
	for name, observation := range cases {
		t.Run(name, func(t *testing.T) {
			if err := observation.Validate(); err == nil {
				t.Fatal("accepted inconsistent observation", observation)
			}
		})
	}
}

func TestObservationCannotClaimTwoNativeHistories(t *testing.T) {
	terminal := result()
	handle := &p.SessionHandle{EngineID: "fake", SessionID: terminal.Execution.SessionID, NativeID: "native", Metadata: map[string]string{"home": "/original-history"}}
	terminal.Handle = handle
	observation := p.Observation{
		Execution: terminal.Execution, InstanceID: terminal.InstanceID, LastSeq: terminal.Seq,
		State: string(terminal.State), Result: &terminal, Handle: handle,
	}
	if err := observation.Validate(); err != nil {
		t.Fatal("matching observation and terminal identity was rejected", err)
	}
	for _, field := range []string{"native", "metadata"} {
		t.Run(field, func(t *testing.T) {
			changed := *handle
			if field == "native" {
				changed.NativeID = "another-native"
			} else {
				changed.Metadata = map[string]string{"home": "/different-history"}
			}
			conflict := observation
			conflict.Handle = &changed
			if err := conflict.Validate(); err == nil {
				t.Fatal("observation and result claimed different native histories")
			}
		})
	}
}
