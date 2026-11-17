package protocol_test

import (
	"reflect"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func TestAgentPostWireCarriesActivityAndDurableDecision(t *testing.T) {
	execution := p.Execution{ProjectID: "p", RunID: "r", AgentID: "a", NodeID: "n", SessionID: "s", ActivityID: "t"}
	request := p.AgentPostRequest{RequestID: "operation", CommandID: "dispatch", Execution: execution, InstanceID: "instance", Body: ""}
	result := p.AgentPostResult{RequestID: request.RequestID, CommandID: request.CommandID, Execution: execution, InstanceID: request.InstanceID, Failure: &p.Failure{Code: "invalid_argument", Message: "empty body"}}
	for _, message := range []p.Message{&request, &result} {
		data, err := p.Encode("frame", message)
		if err != nil {
			t.Fatal(err)
		}
		decoded, err := p.Decode(data)
		if err != nil || !reflect.DeepEqual(decoded.Message, message) {
			t.Fatal(string(data), decoded, err)
		}
	}
	result.PostID = "post"
	if result.Validate() == nil {
		t.Fatal("contradictory publication decision accepted")
	}
	result.Failure = nil
	if result.Validate() != nil {
		t.Fatal("valid success rejected")
	}
	result.PostID = ""
	if result.Validate() == nil {
		t.Fatal("missing publication decision accepted")
	}
	request.InstanceID = ""
	if request.Validate() == nil {
		t.Fatal("unscoped post accepted")
	}
}
