package app

import (
	"context"
	"errors"
	"fmt"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

type executionPeer struct {
	maxConcurrent      int
	engines            []p.EngineRegistration
	link               p.Link
	observe            observeRuns
	lastReconciliation time.Time
	stopSent           map[string]time.Time
}

type observeRuns func(context.Context, []string) ([]p.Observation, error)

// RunExecution dispatches work and accepts durable execution facts. Dispatch can
// stop independently while the executor flushes its pending facts.
func (a *API) RunExecution(lifetime, dispatchLifetime context.Context, link p.Link, observe observeRuns, maxConcurrent int, engines []p.EngineRegistration) (linkErr error) {
	ctx, cancel := context.WithCancel(lifetime)
	defer cancel()
	peer := &executionPeer{maxConcurrent: maxConcurrent, engines: engines, link: link, observe: observe}
	if err := a.attachExecution(ctx, peer); err != nil {
		return fmt.Errorf("execution recovery: %w", err)
	}
	defer a.detachExecution(peer)

	dispatchCtx, cancelDispatch := context.WithCancel(ctx)
	afterDispatch := context.AfterFunc(dispatchLifetime, cancelDispatch)
	defer afterDispatch()
	writerDone := make(chan error, 1)
	go func() {
		err := a.dispatchRequests(dispatchCtx, peer)
		if dispatchCtx.Err() != nil {
			writerDone <- nil
			return
		}
		cancel()
		writerDone <- err
	}()
	defer func() {
		cancelDispatch()
		if err := <-writerDone; err != nil && errors.Is(linkErr, context.Canceled) {
			linkErr = err
		}
	}()

	for {
		frame, err := link.Read(ctx)
		if err != nil {
			return err
		}
		if err := a.receiveExecution(ctx, peer, frame); err != nil {
			return err
		}
	}
}

type executionPolicyError string

func (e executionPolicyError) Error() string { return string(e) }

func (a *API) receiveExecution(ctx context.Context, peer *executionPeer, frame p.Frame) error {
	switch message := frame.Message.(type) {
	case *p.WorkspacePrepared:
		if err := a.projects.AcceptWorkspaceResult(ctx, frame.ID, *message); err != nil {
			return fmt.Errorf("%w: %v", executionPolicyError("Workspace result does not match a persisted request"), err)
		}
	case *p.ProjectPrepared:
		if err := a.projects.AcceptProjectLocationResult(ctx, frame.ID, *message); err != nil {
			return fmt.Errorf("%w: %v", executionPolicyError("Project directory result does not match a persisted request"), err)
		}
	case *p.LocalResultReady:
		if err := a.projects.AcceptPendingResult(ctx, frame.ID, *message); err != nil {
			return fmt.Errorf("apply pending execution result: %w", err)
		}
	case *p.Receipt, *p.Event, *p.ExecutionIssue:
		if err := a.projects.AcceptExecutionFact(ctx, frame.ID, message); err != nil {
			return fmt.Errorf("%w: %v", executionPolicyError("Execution fact does not match a persisted command"), err)
		}
	case *p.AgentPostRequest:
		result, err := a.projects.AcceptPostRequest(ctx, frame.ID, *message)
		if err != nil {
			return fmt.Errorf("%w: %v", executionPolicyError("Agent post does not match a persisted execution"), err)
		}
		// The executor keeps the request pending until it saves the decision.
		return writeExecution(ctx, peer.link, "agent-post-result-"+message.RequestID, result)
	default:
		return executionPolicyError("Unexpected execution fact")
	}
	return nil
}

func writeExecution(ctx context.Context, link p.Link, id string, message p.Message) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	frame, err := p.NewFrame(id, message)
	if err != nil {
		return err
	}
	writeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	return link.Write(writeCtx, frame)
}

func (a *API) dispatchRequests(ctx context.Context, peer *executionPeer) error {
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	// Stop starting dispatch work when the link closes. Let an in-flight
	// SQLite operation finish before the service releases the store.
	storeCtx := context.WithoutCancel(ctx)
	sent := map[string]time.Time{}
	for ctx.Err() == nil {
		if a.execution.Load() == peer {
			locations, err := a.projects.PendingProjectLocations(storeCtx)
			if err != nil {
				return err
			}
			pending := map[string]time.Time{}
			for _, request := range locations {
				last := sent[request.CommandID]
				pending[request.CommandID] = last
				if !last.IsZero() && time.Since(last) < 5*time.Second {
					continue
				}
				ready, err := a.projects.MarkProjectLocationDispatched(storeCtx, request)
				if err != nil {
					return err
				}
				if !ready {
					continue
				}
				if err := writeExecution(ctx, peer.link, request.CommandID, request); err != nil {
					return err
				}
				pending[request.CommandID] = time.Now()
			}
			requests, err := a.projects.PendingWorkspaceRequests(storeCtx)
			if err != nil {
				return err
			}
			for _, request := range requests {
				last := sent[request.CommandID]
				pending[request.CommandID] = last
				if !last.IsZero() && time.Since(last) < 5*time.Second {
					continue
				}
				ready, err := a.projects.MarkWorkspaceDispatched(storeCtx, request)
				if err != nil {
					return err
				}
				if !ready {
					continue
				}
				if err := writeExecution(ctx, peer.link, request.CommandID, request); err != nil {
					return err
				}
				pending[request.CommandID] = time.Now()
			}
			sent = pending
			if err := a.dispatchRuns(ctx, peer); err != nil {
				return err
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
	return ctx.Err()
}
