package protocol

import (
	"encoding/json"
	"errors"
	"reflect"
	"testing"
)

func TestThreadToolArgumentsDecodeToTheSameOperationAcrossBoundaries(t *testing.T) {
	flat := json.RawMessage(`{"threadId":"t1","tags":[]}`)
	fromDriver, err := DecodeThreadToolArguments("update_thread", flat, true)
	if err != nil {
		t.Fatal(err)
	}
	var fromHTTP ThreadToolInput
	if err := json.Unmarshal([]byte(`{"action":"update_thread","threadId":"t1","params":{"tags":[]}}`), &fromHTTP); err != nil {
		t.Fatal(err)
	}
	update, ok := fromDriver.Operation.(*UpdateThread)
	if !ok || fromDriver.ThreadID != "t1" || update.Tags == nil || len(*update.Tags) != 0 || !reflect.DeepEqual(fromHTTP, fromDriver) {
		t.Fatalf("driver: %+v, HTTP: %+v", fromDriver, fromHTTP)
	}
	encoded, err := json.Marshal(fromDriver)
	if err != nil {
		t.Fatal(err)
	}
	if got := string(encoded); got != `{"action":"update_thread","threadId":"t1","params":{"tags":[]}}` {
		t.Fatalf("unexpected HTTP and SQLite request shape: %s", got)
	}
}

func TestThreadToolDecodeRejectsArgumentsOutsideItsOperation(t *testing.T) {
	for _, args := range []string{
		`{"threadId":"t1","title":"unexpected"}`,
		`{"threadId":"t1","afterSequence":true}`,
	} {
		input, err := DecodeThreadToolArguments("read_thread", json.RawMessage(args), true)
		invalid, ok := input.Operation.(*InvalidThreadToolOperation)
		if err != nil || !ok || invalid.Failure.Code != "invalid_argument" || input.ThreadID != "t1" {
			t.Fatalf("expected invalid argument for %s, got %v", args, err)
		}
	}
	_, err := DecodeThreadToolArguments("read_thread", json.RawMessage(`{"threadId":"t1","afterSequence":1} {}`), true)
	var failure *ThreadToolError
	if !errors.As(err, &failure) || failure.Code != "invalid_argument" {
		t.Fatalf("expected trailing object to fail, got %v", err)
	}
	var input ThreadToolInput
	if err := json.Unmarshal([]byte(`{"action":"read_thread","threadId":"t1"}`), &input); err != nil {
		t.Fatal(err)
	}
	if read, ok := input.Operation.(*ReadThread); !ok || read.AfterSequence != 0 {
		t.Fatalf("omitted read cursor did not default to zero: %+v", input)
	}
}
