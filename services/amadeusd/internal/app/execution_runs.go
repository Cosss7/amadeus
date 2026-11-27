package app

import (
	"context"
	"fmt"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/app/project"
)

func (s *executionScheduler) dispatchRuns(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	storeCtx := context.WithoutCancel(ctx)
	if err := s.dispatchStops(ctx); err != nil {
		return err
	}
	pending, err := s.projects.PendingRuns(storeCtx)
	if err != nil {
		return err
	}
	if err := s.reconcileRuns(ctx, pending); err != nil {
		return err
	}
	for _, run := range pending {
		// A sent input may already have executed. Reconnection is resolved by
		// reconciliation, never by issuing another dispatch here.
		if !run.Sent {
			if err := s.sendRun(ctx, run); err != nil {
				return err
			}
		}
	}
	for range s.maxConcurrent {
		if err := ctx.Err(); err != nil {
			return err
		}
		run, err := s.projects.ClaimNextRun(storeCtx, s.maxConcurrent, s.engines)
		if err != nil {
			return err
		}
		if run == nil {
			break
		}
		if err := s.sendRun(ctx, *run); err != nil {
			return err
		}
	}
	return nil
}

func (s *executionScheduler) reconcileRuns(ctx context.Context, pending []project.Run) error {
	if time.Since(s.lastReconciliation) < time.Second {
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
	s.lastReconciliation = time.Now()
	observations, err := s.observe(ctx, commandIDs)
	if err != nil {
		return fmt.Errorf("observe local runs: %w", err)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return s.projects.ApplyObservations(context.WithoutCancel(ctx), observations)
}

func (s *executionScheduler) dispatchStops(ctx context.Context) error {
	storeCtx := context.WithoutCancel(ctx)
	requests, err := s.projects.PendingStops(storeCtx)
	if err != nil {
		return err
	}
	pending := make(map[string]time.Time, len(requests))
	for _, request := range requests {
		last := s.stopSent[request.ID]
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
		if err := writeExecution(ctx, s.link, request.ID, request.Request); err != nil {
			return err
		}
		pending[request.ID] = time.Now()
	}
	s.stopSent = pending
	return nil
}

func (s *executionScheduler) sendRun(ctx context.Context, run project.Run) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	ready, err := s.projects.MarkRunDispatched(context.WithoutCancel(ctx), run.ID)
	if err != nil || !ready {
		return err
	}
	return writeExecution(ctx, s.link, run.Dispatch.CommandID, run.Dispatch)
}
