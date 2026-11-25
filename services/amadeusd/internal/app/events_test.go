package app

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/app/project"
)

type receivedChange struct {
	State     bool     `json:"state"`
	Threads   bool     `json:"threads"`
	ThreadIDs []string `json:"threadIds"`
}

func TestEventsReportCommittedViewChanges(t *testing.T) {
	api, server, db := testExecutionAPI(t)
	first, second := openEvents(t, server), openEvents(t, server)
	check := func(want receivedChange) {
		t.Helper()
		for _, reader := range []*bufio.Reader{first, second} {
			name, err := reader.ReadString('\n')
			if err != nil || name != "event: change\n" {
				t.Fatalf("got event %q, %v", name, err)
			}
			payload, err := reader.ReadString('\n')
			if err != nil || !strings.HasPrefix(payload, "data: ") {
				t.Fatalf("got event payload %q, %v", payload, err)
			}
			var got receivedChange
			if err := json.Unmarshal([]byte(strings.TrimPrefix(payload, "data: ")), &got); err != nil || !reflect.DeepEqual(got, want) {
				t.Fatalf("got change %+v, %v, want %+v", got, err, want)
			}
			if end, err := reader.ReadString('\n'); err != nil || end != "\n" {
				t.Fatalf("got event terminator %q, %v", end, err)
			}
		}
	}

	var agent project.RegisteredAgent
	call(t, server, "POST", "/api/agents", `{"name":"helper","engineId":"fake"}`, 201, &agent)
	check(receivedChange{State: true})
	var created project.Project
	call(t, server, "POST", "/api/projects", `{"name":"Project","path":"/repo"}`, 201, &created)
	check(receivedChange{State: true})

	var detail project.ThreadDetail
	input := `{"clientId":"create","title":"Thread","projectId":"` + created.ID + `","body":"Start work","mention":{"kind":"registered_agent","id":"` + agent.ID + `"}}`
	call(t, server, "POST", "/api/threads", input, 201, &detail)
	threadIDs := []string{detail.Thread.ID}
	check(receivedChange{Threads: true, ThreadIDs: threadIDs})
	call(t, server, "POST", "/api/threads", input, 201, nil) // An idempotent replay must remain silent.

	ctx := t.Context()
	peer := &executionPeer{registration: p.Register{NodeID: LocalNodeID, Name: "Local", Version: "test", MaxConcurrent: 1}}
	if err := api.attachNodeExecution(ctx, peer); err != nil {
		t.Fatal(err)
	}
	check(receivedChange{State: true})
	if run, err := api.projects.ClaimNextRun(ctx, peer.registration); err != nil || run != nil {
		t.Fatalf("expected an empty scheduling pass, got %v, %v", run, err)
	}
	requests, err := api.projects.PendingProjectLocations(ctx, LocalNodeID)
	if err != nil || len(requests) != 1 {
		t.Fatalf("expected one directory attempt, got %v, %v", requests, err)
	}
	request := requests[0]
	if dispatched, err := api.projects.MarkProjectLocationDispatched(ctx, request); err != nil || !dispatched {
		t.Fatalf("dispatch directory preparation: %v, %v", dispatched, err)
	}
	check(receivedChange{State: true})

	result := p.ProjectPrepared{
		CommandID: request.CommandID, NodeID: request.NodeID, ProjectID: request.ProjectID, State: "failed",
		Failure: &p.Failure{Code: "unavailable", Message: "Directory could not be prepared"},
	}
	if _, err := db.Exec(`create trigger reject_change before delete on view_change
		begin select raise(abort,'injected transaction failure'); end`); err != nil {
		t.Fatal(err)
	}
	if err := api.projects.AcceptProjectLocationResult(ctx, LocalNodeID, "project-failed", result); err == nil {
		t.Fatal("expected the transaction to roll back")
	}
	if _, err := db.Exec("drop trigger reject_change"); err != nil {
		t.Fatal(err)
	}
	endpoint := "/api/threads/" + detail.Thread.ID
	call(t, server, "GET", endpoint, "", 200, &detail)
	if got := detail.Workspaces[0].LocationFailure; got != nil {
		t.Fatalf("read a failure from a rolled back transaction: %v", got)
	}
	call(t, server, "POST", endpoint+"/works/"+detail.Posts[0].Work.ID+"/cancel", `{}`, 200, nil)
	check(receivedChange{ThreadIDs: threadIDs})

	if err := api.projects.AcceptProjectLocationResult(ctx, LocalNodeID, "project-failed", result); err != nil {
		t.Fatal(err)
	}
	check(receivedChange{State: true, ThreadIDs: threadIDs})
	call(t, server, "GET", endpoint, "", 200, &detail)
	if !reflect.DeepEqual(detail.Workspaces[0].LocationFailure, result.Failure) || len(detail.Posts) != 1 {
		t.Fatalf("the event did not lead to a committed workspace update: %+v", detail)
	}

	api.detachNodeExecution(peer)
	check(receivedChange{State: true})
	api.CloseEventStreams()
	if _, err := first.ReadByte(); !errors.Is(err, io.EOF) {
		t.Fatalf("event stream did not close cleanly: %v", err)
	}
}

func openEvents(t *testing.T, server *httptest.Server) *bufio.Reader {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	t.Cleanup(cancel)
	request, err := http.NewRequestWithContext(ctx, "GET", server.URL+"/api/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	response, err := server.Client().Do(request)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { response.Body.Close() })
	if response.StatusCode != 200 || !strings.HasPrefix(response.Header.Get("Content-Type"), "text/event-stream") {
		t.Fatalf("could not subscribe to events: %d, %v", response.StatusCode, response.Header)
	}
	reader := bufio.NewReader(response.Body)
	if ready, err := reader.ReadString('\n'); err != nil || ready != ": ready\n" {
		t.Fatalf("subscription was not ready: %q, %v", ready, err)
	}
	if end, err := reader.ReadString('\n'); err != nil || end != "\n" {
		t.Fatalf("got ready terminator %q, %v", end, err)
	}
	return reader
}

func TestEventStreamCoalescesChangesWithoutDroppingThreadIDs(t *testing.T) {
	stream := newEventStream()
	subscriber := stream.subscribe()
	stream.publish(project.ViewChanges{State: true, ThreadIDs: map[string]struct{}{"a": {}}})
	<-subscriber.wake
	stream.publish(project.ViewChanges{Threads: true, ThreadIDs: map[string]struct{}{"a": {}, "b": {}}})
	stream.publish(project.ViewChanges{ThreadIDs: map[string]struct{}{"c": {}}})
	if got := stream.take(subscriber); !got.State || !got.Threads || !reflect.DeepEqual(got.ThreadIDs, map[string]struct{}{"a": {}, "b": {}, "c": {}}) {
		t.Fatalf("changes were lost before the stream could write: %+v", got)
	}
	select {
	case <-subscriber.wake:
		t.Fatal("already read changes woke the subscriber a second time")
	default:
	}
	stream.publish(project.ViewChanges{State: true})
	select {
	case <-subscriber.wake:
		if got := stream.take(subscriber); !got.State || got.Threads || len(got.ThreadIDs) != 0 {
			t.Fatalf("a subsequent change was lost or included the previous batch: %+v", got)
		}
	default:
		t.Fatal("a subsequent publication did not wake the subscriber")
	}
}
