package protocol_test

import (
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func execution() p.Execution {
	return p.Execution{ProjectID: "project-1", RunID: "run-1", AgentID: "worker-1",
		SessionID: "session-1", ActivityID: "activity-1"}
}

func result() p.Result {
	return p.Result{Execution: execution(), InstanceID: "instance-1", CommandID: "command-1",
		Seq: 2, OccurredAt: time.Date(2026, 11, 9, 0, 0, 0, 0, time.UTC), State: p.Completed, Output: "done"}
}

func TestMessageRoundTrips(t *testing.T) {
	r := result()
	messages := []p.Message{
		p.Dispatch{CommandID: "command-1", Execution: execution(), Config: p.SessionConfig{DriverID: "fake", Cwd: "/work"}, Input: "work"},
		p.Cancel{CommandID: "cancel-1", Execution: execution(), Reason: "user requested"},
		p.Receipt{CommandID: "command-1", Execution: execution(), Admission: p.Unknown, Failure: &p.Failure{Code: "transport_lost", Message: "acceptance is unproven"}},
		p.Receipt{CommandID: "command-1", Execution: execution(), InstanceID: "instance-1", Admission: p.Admitted,
			Handle: &p.SessionHandle{DriverID: "fake", SessionID: execution().SessionID, NativeID: "confirmed-native"}},
		p.Event{Execution: execution(), InstanceID: "instance-1", CommandID: "command-1", Seq: 1, OccurredAt: r.OccurredAt,
			Kind: p.ToolCall, Tool: &p.Tool{CallID: "tool-1", Name: "read", Input: json.RawMessage(`{"path":"a.txt"}`)}},
		r,
	}
	for _, message := range messages {
		t.Run(reflect.TypeOf(message).Name(), func(t *testing.T) {
			encoded, err := p.Encode("frame-1", message)
			if err != nil {
				t.Fatal(err)
			}
			frame, err := p.Decode(encoded)
			if err != nil {
				t.Fatal(err)
			}
			if frame.ID != "frame-1" {
				t.Fatalf("lost frame identity: %s", frame.ID)
			}
			again, err := p.Encode(frame.ID, frame.Message)
			if err != nil {
				t.Fatal(err)
			}
			if string(again) != string(encoded) {
				t.Fatalf("round trip changed message:\n%s\n%s", encoded, again)
			}
		})
	}
}

func TestDecodeSavedDshSessionBinding(t *testing.T) {
	receipt := p.Receipt{
		CommandID: "command-1", Execution: execution(), InstanceID: "instance-1", Admission: p.Admitted,
		Handle: &p.SessionHandle{DriverID: "dsh", SessionID: execution().SessionID, NativeID: "native",
			Binding: p.SessionBinding{Cwd: "/work", Home: "/history"}},
	}
	encoded, err := p.Encode("frame-1", receipt)
	if err != nil {
		t.Fatal(err)
	}
	saved := strings.Replace(string(encoded), `"home":"/history"`, `"home":"/history","resume":"false"`, 1)
	if saved == string(encoded) {
		t.Fatalf("encoded handle has no history directory: %s", encoded)
	}
	frame, err := p.Decode([]byte(saved))
	if err != nil {
		t.Fatal(err)
	}
	if binding := frame.Message.(*p.Receipt).Handle.Binding; binding != receipt.Handle.Binding {
		t.Fatalf("stored binding changed: %+v", binding)
	}
}

func TestLanguageNeutralFlowFixture(t *testing.T) {
	data, err := os.ReadFile("testdata/flow.json")
	if err != nil {
		t.Fatal(err)
	}
	var frames []json.RawMessage
	if err := json.Unmarshal(data, &frames); err != nil {
		t.Fatal(err)
	}
	if len(frames) != 4 {
		t.Fatalf("expected two dispatch/result pairs, got %d", len(frames))
	}
	for _, data := range frames {
		frame, err := p.Decode(data)
		if err != nil {
			t.Fatalf("%s: %v", data, err)
		}
		if _, err := p.Encode(frame.ID, frame.Message); err != nil {
			t.Fatal(err)
		}
	}
}

func TestDecodeRejectsMalformedOrUnsupportedFrames(t *testing.T) {
	prepare := p.PrepareProject{CommandID: "c", ProjectID: "p", Directory: "/repo"}
	encoded, err := p.Encode("f", prepare)
	if err != nil {
		t.Fatal(err)
	}
	valid := string(encoded)
	version := fmt.Sprintf(`"version":%d`, p.Version)
	cases := map[string]string{
		"future version":         strings.Replace(valid, version, fmt.Sprintf(`"version":%d`, p.Version+1), 1),
		"previous version":       strings.Replace(valid, version, fmt.Sprintf(`"version":%d`, p.Version-1), 1),
		"missing version":        strings.Replace(valid, version+",", "", 1),
		"business RPC":           strings.Replace(valid, "project.prepare", "task.create", 1),
		"removed registration":   strings.Replace(valid, "project.prepare", "register", 1),
		"unknown envelope field": strings.Replace(valid, `{"version"`, `{"secret":true,"version"`, 1),
		"unknown payload field":  strings.Replace(valid, `"commandId":"c"`, `"nodeId":"n","commandId":"c"`, 1),
		"null payload":           valid[:strings.Index(valid, `"payload":`)] + `"payload":null}`,
		"missing payload":        valid[:strings.Index(valid, `,"payload":`)] + "}",
		"missing identity":       strings.Replace(valid, `"id":"f",`, "", 1),
		"trailing value":         valid + `{}`,
		"array":                  `[]`,
		"empty":                  ``,
	}
	for name, data := range cases {
		t.Run(name, func(t *testing.T) {
			if _, err := p.Decode([]byte(data)); err == nil {
				t.Fatal("accepted invalid frame")
			}
		})
	}
	var typedNil *p.PrepareProject
	if _, err := p.Encode("f", typedNil); err == nil {
		t.Fatal("accepted typed nil")
	}
	if _, err := p.Encode("", prepare); err == nil {
		t.Fatal("accepted empty identity")
	}
}

func TestTerminalCancellationRequiresWorkloadProof(t *testing.T) {
	for _, mode := range []p.InterruptMode{p.InterruptTurn, p.InterruptProcess} {
		for _, workload := range []p.ExitStatus{p.ExitLive, p.ExitUnproven, p.ExitExited, p.ExitNotApplicable} {
			for _, root := range []p.ExitStatus{p.ExitLive, p.ExitUnproven, p.ExitExited, p.ExitNotApplicable} {
				r := result()
				r.State = p.Cancelled
				r.Stop = &p.StopEvidence{Mode: mode, Requested: true, ActivityStopped: true, Root: root, Workload: workload}
				want := (workload == p.ExitExited || workload == p.ExitNotApplicable) &&
					(mode == p.InterruptTurn || root == p.ExitExited || root == p.ExitNotApplicable)
				if got := r.Validate() == nil; got != want {
					t.Fatalf("mode=%s root=%s workload=%s: valid=%v, want=%v", mode, root, workload, got, want)
				}
			}
		}
	}
	r := result()
	r.State = p.Cancelled
	if r.Validate() == nil {
		t.Fatal("cancellation without proof was accepted")
	}
	// Cleanup uncertainty is a separate fact and must not erase a native completion.
	r.State = p.Completed
	r.Stop = &p.StopEvidence{Mode: p.InterruptProcess, Root: p.ExitUnproven, Workload: p.ExitUnproven}
	if err := r.Validate(); err != nil {
		t.Fatal(err)
	}
}

func TestCrossIdentityAndStateValidation(t *testing.T) {
	r := result()
	cases := map[string]p.Message{
		"accepted without instance": p.Receipt{CommandID: "c", Execution: execution(), Admission: p.Accepted},
		"unknown without reason":    p.Receipt{CommandID: "c", Execution: execution(), Admission: p.Unknown},
		"receipt handle for another session": p.Receipt{CommandID: "c", Execution: execution(), Admission: p.Admitted,
			Handle: &p.SessionHandle{DriverID: "fake", SessionID: "another-session", NativeID: "native"}},
		"resume another session": p.Dispatch{CommandID: "c", Execution: execution(), Config: p.SessionConfig{DriverID: "fake", Cwd: "/work"}, Input: "work",
			Resume: &p.SessionHandle{DriverID: "fake", SessionID: "another", NativeID: "native"}},
		"event with mixed payloads": p.Event{Execution: execution(), InstanceID: "i", CommandID: "c", Seq: 1, OccurredAt: r.OccurredAt, Kind: p.MessageText, Text: "hi", Usage: &p.Usage{}},
	}
	for name, message := range cases {
		t.Run(name, func(t *testing.T) {
			if _, err := p.Encode("f", message); err == nil {
				t.Fatal("accepted invalid message")
			}
		})
	}
}
