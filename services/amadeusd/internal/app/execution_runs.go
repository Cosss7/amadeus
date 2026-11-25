package app

import (
	"context"
	"errors"
	"fmt"
	"log"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/app/project"
)

func (a *API) attachNodeExecution(ctx context.Context, peer *executionPeer) error {
	a.executionMu.Lock()
	defer a.executionMu.Unlock()
	if a.execution.Load() != nil {
		return errors.New("local executor is already attached")
	}
	if err := a.projects.ValidateNodeRegistration(ctx, peer.registration); err != nil {
		return err
	}
	if err := a.projects.RecoverLocalRuns(ctx, peer.registration.NodeID); err != nil {
		return err
	}
	a.execution.Store(peer)
	a.events.publish(project.ViewChanges{State: true})
	return nil
}

func (a *API) detachNodeExecution(peer *executionPeer) {
	a.executionMu.Lock()
	defer a.executionMu.Unlock()
	if a.execution.CompareAndSwap(peer, nil) {
		a.events.publish(project.ViewChanges{State: true})
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if err := a.projects.MarkNodeUncertain(ctx, peer.registration.NodeID); err != nil {
			log.Printf("Node %s disconnected execution state: %v", peer.registration.NodeID, err)
		}
	}
}

func (a *API) dispatchRuns(ctx context.Context, peer *executionPeer) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	storeCtx := context.WithoutCancel(ctx)
	if err := a.dispatchStops(ctx, peer); err != nil {
		return err
	}
	pending, err := a.projects.PendingRuns(storeCtx, peer.registration.NodeID)
	if err != nil {
		return err
	}
	if err := a.reconcileRuns(ctx, peer, pending); err != nil {
		return err
	}
	for _, run := range pending {
		// A sent input may already have executed. Reconnection is resolved by
		// reconciliation, never by issuing another dispatch here.
		if !run.Sent {
			if err := a.sendRun(ctx, peer, run); err != nil {
				return err
			}
		}
	}
	for range peer.registration.MaxConcurrent {
		if err := ctx.Err(); err != nil {
			return err
		}
		run, err := a.projects.ClaimNextRun(storeCtx, peer.registration)
		if err != nil {
			return err
		}
		if run == nil {
			break
		}
		if err := a.sendRun(ctx, peer, *run); err != nil {
			return err
		}
	}
	return nil
}

func (a *API) reconcileRuns(ctx context.Context, peer *executionPeer, pending []project.Run) error {
	if time.Since(peer.lastReconciliation) < time.Second {
		return nil
	}
	var commandIDs []string
	needsReconciliation := false
	for _, run := range pending {
		if !run.Sent {
			continue
		}
		needsReconciliation = needsReconciliation || run.NeedsReconcile || run.State == "unknown" || run.Rejected || run.Result != nil || run.Receipt != nil && run.Receipt.Admission == p.Unknown
		commandIDs = append(commandIDs, run.Dispatch.CommandID)
	}
	if !needsReconciliation {
		return nil
	}
	peer.lastReconciliation = time.Now()
	observations, err := peer.observe(ctx, commandIDs)
	if err != nil {
		return fmt.Errorf("observe local runs: %w", err)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return a.projects.ApplyObservations(context.WithoutCancel(ctx), peer.registration.NodeID, observations)
}

func (a *API) dispatchStops(ctx context.Context, peer *executionPeer) error {
	storeCtx := context.WithoutCancel(ctx)
	requests, err := a.projects.PendingStops(storeCtx, peer.registration.NodeID)
	if err != nil {
		return err
	}
	pending := make(map[string]time.Time, len(requests))
	for _, request := range requests {
		last := peer.stopSent[request.ID]
		pending[request.ID] = last
		if !last.IsZero() && time.Since(last) < time.Second {
			continue
		}
		ready, err := a.projects.MarkStopDispatched(storeCtx, request.ID)
		if err != nil {
			return err
		}
		if !ready {
			continue
		}
		if err := writeExecution(ctx, peer.link, request.ID, request.Request); err != nil {
			return err
		}
		pending[request.ID] = time.Now()
	}
	peer.stopSent = pending
	return nil
}

func (a *API) sendRun(ctx context.Context, peer *executionPeer, run project.Run) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	ready, err := a.projects.MarkRunDispatched(context.WithoutCancel(ctx), run.ID)
	if err != nil || !ready {
		return err
	}
	return writeExecution(ctx, peer.link, run.Dispatch.CommandID, run.Dispatch)
}
