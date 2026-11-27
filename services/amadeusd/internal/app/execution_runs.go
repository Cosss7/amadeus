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

func (s *ExecutionScheduler) attachExecution(ctx context.Context, peer *executionPeer) error {
	s.executionMu.Lock()
	defer s.executionMu.Unlock()
	if s.execution.Load() != nil {
		return errors.New("executor is already attached")
	}
	if err := s.projects.RecoverLocalRuns(ctx); err != nil {
		return err
	}
	s.execution.Store(peer)
	s.viewsChanged(project.ViewChanges{State: true})
	return nil
}

func (s *ExecutionScheduler) detachExecution(peer *executionPeer) {
	s.executionMu.Lock()
	defer s.executionMu.Unlock()
	if s.execution.CompareAndSwap(peer, nil) {
		s.viewsChanged(project.ViewChanges{State: true})
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if err := s.projects.MarkExecutionsUncertain(ctx); err != nil {
			log.Printf("mark pending executions uncertain: %v", err)
		}
	}
}

func (s *ExecutionScheduler) dispatchRuns(ctx context.Context, peer *executionPeer) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	storeCtx := context.WithoutCancel(ctx)
	if err := s.dispatchStops(ctx, peer); err != nil {
		return err
	}
	pending, err := s.projects.PendingRuns(storeCtx)
	if err != nil {
		return err
	}
	if err := s.reconcileRuns(ctx, peer, pending); err != nil {
		return err
	}
	for _, run := range pending {
		// A sent input may already have executed. Reconnection is resolved by
		// reconciliation, never by issuing another dispatch here.
		if !run.Sent {
			if err := s.sendRun(ctx, peer, run); err != nil {
				return err
			}
		}
	}
	for range peer.maxConcurrent {
		if err := ctx.Err(); err != nil {
			return err
		}
		run, err := s.projects.ClaimNextRun(storeCtx, peer.maxConcurrent, peer.engines)
		if err != nil {
			return err
		}
		if run == nil {
			break
		}
		if err := s.sendRun(ctx, peer, *run); err != nil {
			return err
		}
	}
	return nil
}

func (s *ExecutionScheduler) reconcileRuns(ctx context.Context, peer *executionPeer, pending []project.Run) error {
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
	return s.projects.ApplyObservations(context.WithoutCancel(ctx), observations)
}

func (s *ExecutionScheduler) dispatchStops(ctx context.Context, peer *executionPeer) error {
	storeCtx := context.WithoutCancel(ctx)
	requests, err := s.projects.PendingStops(storeCtx)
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
		ready, err := s.projects.MarkStopDispatched(storeCtx, request.ID)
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

func (s *ExecutionScheduler) sendRun(ctx context.Context, peer *executionPeer, run project.Run) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	ready, err := s.projects.MarkRunDispatched(context.WithoutCancel(ctx), run.ID)
	if err != nil || !ready {
		return err
	}
	return writeExecution(ctx, peer.link, run.Dispatch.CommandID, run.Dispatch)
}
