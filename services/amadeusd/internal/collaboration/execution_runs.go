package collaboration

import (
	"context"
	"crypto/rand"
	"log"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/collaboration/project"
)

func (a *API) attachNodeExecution(ctx context.Context, peer *executionPeer) error {
	unlock := a.hub.lockNodeExecution(peer.registration.NodeID)
	defer unlock()
	if err := a.projects.RequeueUnsentRuns(ctx, peer.registration.NodeID); err != nil {
		return err
	}
	if err := a.projects.MarkNodeUncertain(ctx, peer.registration.NodeID); err != nil {
		return err
	}
	a.hub.attachExecution(peer)
	return nil
}

func (a *API) detachNodeExecution(peer *executionPeer) {
	unlock := a.hub.lockNodeExecution(peer.registration.NodeID)
	defer unlock()
	if a.hub.dropExecution(peer) {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if err := a.projects.MarkNodeUncertain(ctx, peer.registration.NodeID); err != nil {
			log.Printf("Node %s disconnected execution state: %v", peer.registration.NodeID, err)
		}
	}
}

func (a *API) dispatchRuns(ctx context.Context, peer *executionPeer) error {
	unlock := a.hub.lockNodeExecution(peer.registration.NodeID)
	defer unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	storeCtx := context.WithoutCancel(ctx)
	a.hub.mu.Lock()
	current := a.hub.peers[peer.registration.NodeID] == peer && a.hub.nodes[peer.registration.NodeID].Online
	onlineNodes := make([]string, 0, len(a.hub.peers))
	for nodeID := range a.hub.peers {
		if a.hub.nodes[nodeID].Online {
			onlineNodes = append(onlineNodes, nodeID)
		}
	}
	a.hub.mu.Unlock()
	if !current {
		return nil
	}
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
		run, err := a.projects.ClaimNextRun(storeCtx, peer.registration, onlineNodes...)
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
	known := []p.Cursor{}
	for _, run := range pending {
		needsReconciliation := run.NeedsReconcile || run.State == "unknown" || run.Rejected || run.Result != nil || run.Receipt != nil && run.Receipt.Admission == p.Unknown
		if run.Sent && needsReconciliation {
			known = append(known, p.Cursor{Execution: run.Dispatch.Execution, InstanceID: run.InstanceID, LastSeq: run.LastSeq})
		}
	}
	if len(known) == 0 {
		return nil
	}
	peer.reconcileMu.Lock()
	if peer.reconciliations == nil {
		peer.reconciliations = map[string]uint64{}
	}
	// Keep outstanding requests valid when a node takes longer to answer.
	// Backpressure limits memory without expiring every slow response.
	if len(peer.reconciliations) >= 8 {
		peer.reconcileMu.Unlock()
		return nil
	}
	id := "reconcile-" + rand.Text()
	peer.reconcileNext++
	peer.reconciliations[id] = peer.reconcileNext
	peer.reconcileMu.Unlock()
	peer.lastReconciliation = time.Now()
	return writeExecution(ctx, peer.link, id, p.ReconcileRequest{NodeID: peer.registration.NodeID, RequestID: id, Known: known})
}

func (a *API) acceptReconciliation(ctx context.Context, peer *executionPeer, messageID string, response p.ReconcileResponse) error {
	unlock := a.hub.lockNodeExecution(peer.registration.NodeID)
	defer unlock()
	a.hub.mu.Lock()
	current := a.hub.peers[peer.registration.NodeID] == peer
	a.hub.mu.Unlock()
	requestID := ""
	peer.reconcileMu.Lock()
	order, issued := peer.reconciliations[response.RequestID]
	if current && issued && order >= peer.reconcileApplied {
		requestID = response.RequestID
	}
	peer.reconcileMu.Unlock()
	if err := a.projects.ApplyReconciliation(ctx, peer.registration.NodeID, messageID, response, requestID); err != nil {
		return err
	}
	if requestID != "" {
		peer.reconcileMu.Lock()
		if order > peer.reconcileApplied {
			peer.reconcileApplied = order
		}
		for previous, previousOrder := range peer.reconciliations {
			if previousOrder < peer.reconcileApplied {
				delete(peer.reconciliations, previous)
			}
		}
		peer.reconcileMu.Unlock()
	}
	return nil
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
