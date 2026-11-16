package main

import (
	"context"
	"log"
	"time"

	"github.com/Cosss7/tina/services/control-plane/internal/project"
)

func (a *API) attachNodeExecution(ctx context.Context, peer *executionPeer) error {
	unlock := a.hub.lockNodeExecution(peer.registration.NodeID)
	defer unlock()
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
	a.hub.mu.Lock()
	current := a.hub.peers[peer.registration.NodeID] == peer && a.hub.nodes[peer.registration.NodeID].Online
	a.hub.mu.Unlock()
	if !current {
		return nil
	}
	pending, err := a.projects.PendingRuns(ctx, peer.registration.NodeID)
	if err != nil {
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
		run, err := a.projects.ClaimNextRun(ctx, peer.registration)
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

func (a *API) sendRun(ctx context.Context, peer *executionPeer, run project.Run) error {
	ready, err := a.projects.MarkRunDispatched(ctx, run.ID)
	if err != nil || !ready {
		return err
	}
	return writeExecution(ctx, peer.conn, run.Dispatch.CommandID, run.Dispatch)
}
