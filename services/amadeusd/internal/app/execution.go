package app

import (
	"context"
	"errors"
	"fmt"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

type executionPeer struct {
	registration       p.Register
	link               p.Link
	reconciliations    map[string]uint64
	reconcileNext      uint64
	reconcileApplied   uint64
	lastReconciliation time.Time
	stopSent           map[string]time.Time
}

// RunLocal dispatches work and accepts durable execution facts. Dispatch can
// stop independently while the executor flushes its pending facts.
func (a *API) RunLocal(lifetime, dispatchLifetime context.Context, nodeID string, link p.Link) (linkErr error) {
	ctx, cancel := context.WithCancel(lifetime)
	defer cancel()
	firstCtx, firstCancel := context.WithTimeout(ctx, 5*time.Second)
	frame, err := link.Read(firstCtx)
	firstCancel()
	if err != nil {
		return err
	}
	registration, ok := frame.Message.(*p.Register)
	if !ok || registration.NodeID != nodeID {
		return fmt.Errorf("expected registration for node %s", nodeID)
	}
	peer := &executionPeer{registration: *registration, link: link}
	if err := a.attachNodeExecution(ctx, peer); err != nil {
		return fmt.Errorf("execution recovery: %w", err)
	}
	defer a.detachNodeExecution(peer)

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
	nodeID := peer.registration.NodeID
	switch message := frame.Message.(type) {
	case *p.WorkspacePrepared:
		if err := a.projects.AcceptWorkspaceResult(ctx, nodeID, frame.ID, *message); err != nil {
			return fmt.Errorf("%w: %v", executionPolicyError("Workspace result does not match a persisted request"), err)
		}
	case *p.ProjectPrepared:
		if err := a.projects.AcceptProjectLocationResult(ctx, nodeID, frame.ID, *message); err != nil {
			return fmt.Errorf("%w: %v", executionPolicyError("Project directory result does not match a persisted request"), err)
		}
	case *p.LocalResultReady:
		if err := a.projects.AcceptPendingResult(ctx, nodeID, frame.ID, *message); err != nil {
			return fmt.Errorf("apply pending execution result: %w", err)
		}
		return nil
	case *p.Receipt, *p.Event:
		if err := a.projects.AcceptExecutionFact(ctx, nodeID, frame.ID, message); err != nil {
			return fmt.Errorf("%w: %v", executionPolicyError("Execution fact does not match a persisted command"), err)
		}
	case *p.ReconcileResponse:
		if err := a.acceptReconciliation(ctx, peer, frame.ID, *message); err != nil {
			return fmt.Errorf("%w: %v", executionPolicyError("Reconciliation does not match persisted execution"), err)
		}
	case *p.AgentPostRequest:
		result, err := a.projects.AcceptPostRequest(ctx, nodeID, frame.ID, *message)
		if err != nil {
			return fmt.Errorf("%w: %v", executionPolicyError("Agent post does not match a persisted execution"), err)
		}
		// The committed decision is the acknowledgement. The node keeps its
		// stable request pending until this result has been saved locally.
		return writeExecution(ctx, peer.link, "agent-post-result-"+message.RequestID, result)
	default:
		return executionPolicyError("Unexpected execution fact")
	}
	return writeExecution(ctx, peer.link, "ack-"+frame.ID, p.Ack{NodeID: nodeID, MessageID: frame.ID})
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
			locations, err := a.projects.PendingProjectLocations(storeCtx, peer.registration.NodeID)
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
			requests, err := a.projects.PendingWorkspaceRequests(storeCtx, peer.registration)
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
