package app

import (
	"encoding/json"
	"errors"
	"io"
	"maps"
	"net/http"
	"slices"
	"sync"
	"time"

	"github.com/Cosss7/amadeus/services/amadeusd/internal/app/project"
)

const eventHeartbeatInterval = 15 * time.Second
const eventWriteTimeout = 2 * time.Second

type EventStream struct {
	mu          sync.Mutex
	subscribers map[*eventSubscriber]struct{}
	done        chan struct{}
}

type eventSubscriber struct {
	wake    chan struct{}
	pending project.ViewChanges
}

func NewEventStream() *EventStream {
	return &EventStream{
		subscribers: make(map[*eventSubscriber]struct{}),
		done:        make(chan struct{}),
	}
}

func (stream *EventStream) subscribe() *eventSubscriber {
	stream.mu.Lock()
	defer stream.mu.Unlock()
	select {
	case <-stream.done:
		return nil
	default:
	}
	subscriber := &eventSubscriber{wake: make(chan struct{}, 1)}
	stream.subscribers[subscriber] = struct{}{}
	return subscriber
}

func (stream *EventStream) unsubscribe(subscriber *eventSubscriber) {
	stream.mu.Lock()
	defer stream.mu.Unlock()
	delete(stream.subscribers, subscriber)
}

func (stream *EventStream) Publish(changes project.ViewChanges) {
	stream.mu.Lock()
	defer stream.mu.Unlock()
	for subscriber := range stream.subscribers {
		pending := &subscriber.pending
		pending.State = pending.State || changes.State
		pending.Threads = pending.Threads || changes.Threads
		if len(changes.ThreadIDs) != 0 {
			if pending.ThreadIDs == nil {
				pending.ThreadIDs = make(map[string]struct{})
			}
			maps.Copy(pending.ThreadIDs, changes.ThreadIDs)
		}
		select {
		case subscriber.wake <- struct{}{}:
		default:
		}
	}
}

func (stream *EventStream) take(subscriber *eventSubscriber) project.ViewChanges {
	stream.mu.Lock()
	defer stream.mu.Unlock()
	changes := subscriber.pending
	subscriber.pending = project.ViewChanges{}
	// A publication may have signalled again after the handler took its wake-up.
	// Its changes are already included in this batch.
	select {
	case <-subscriber.wake:
	default:
	}
	return changes
}

func (stream *EventStream) Close() {
	stream.mu.Lock()
	defer stream.mu.Unlock()
	select {
	case <-stream.done:
	default:
		close(stream.done)
	}
}

func (stream *EventStream) serve(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	subscriber := stream.subscribe()
	if subscriber == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	defer stream.unsubscribe(subscriber)

	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	controller := http.NewResponseController(w)
	write := func(message string) error {
		err := controller.SetWriteDeadline(time.Now().Add(eventWriteTimeout))
		if err == nil {
			defer controller.SetWriteDeadline(time.Time{})
		} else if !errors.Is(err, http.ErrNotSupported) {
			return err
		}
		if _, err := io.WriteString(w, message); err != nil {
			return err
		}
		return controller.Flush()
	}
	if err := write(": ready\n\n"); err != nil {
		return
	}

	heartbeat := time.NewTicker(eventHeartbeatInterval)
	defer heartbeat.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-stream.done:
			return
		case <-heartbeat.C:
			if err := write(": heartbeat\n\n"); err != nil {
				return
			}
		case <-subscriber.wake:
			changes := stream.take(subscriber)
			data, err := json.Marshal(struct {
				State     bool     `json:"state,omitempty"`
				Threads   bool     `json:"threads,omitempty"`
				ThreadIDs []string `json:"threadIds,omitempty"`
			}{changes.State, changes.Threads, slices.Sorted(maps.Keys(changes.ThreadIDs))})
			if err != nil || write("event: change\ndata: "+string(data)+"\n\n") != nil {
				return
			}
		}
	}
}
