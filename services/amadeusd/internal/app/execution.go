package app

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/app/project"
)

type ExecutionScheduler struct {
	projects     *project.Service
	viewsChanged func(project.ViewChanges)
	executionMu  sync.Mutex
	execution    atomic.Pointer[executionPeer]
}

type ExecutionStatus struct {
	Ready   bool
	Engines []p.EngineRegistration
}

func NewExecutionScheduler(projects *project.Service, viewsChanged func(project.ViewChanges)) *ExecutionScheduler {
	return &ExecutionScheduler{projects: projects, viewsChanged: viewsChanged}
}

func (s *ExecutionScheduler) Status() ExecutionStatus {
	peer := s.execution.Load()
	if peer == nil {
		return ExecutionStatus{}
	}
	return ExecutionStatus{Ready: true, Engines: slices.Clone(peer.engines)}
}

type executionPeer struct {
	maxConcurrent      int
	engines            []p.EngineRegistration
	link               p.Link
	observe            observeRuns
	lastReconciliation time.Time
	stopSent           map[string]time.Time
}

type observeRuns func(context.Context, []string) ([]p.Observation, error)

// Run dispatches work and accepts durable execution facts. Dispatch can
// stop independently while the executor flushes its pending facts.
func (s *ExecutionScheduler) Run(lifetime, dispatchLifetime context.Context, link p.Link, observe observeRuns, maxConcurrent int, engines []p.EngineRegistration) (linkErr error) {
	ctx, cancel := context.WithCancel(lifetime)
	defer cancel()
	peer := &executionPeer{maxConcurrent: maxConcurrent, engines: engines, link: link, observe: observe}
	if err := s.attachExecution(ctx, peer); err != nil {
		return fmt.Errorf("execution recovery: %w", err)
	}
	defer s.detachExecution(peer)

	dispatchCtx, cancelDispatch := context.WithCancel(ctx)
	afterDispatch := context.AfterFunc(dispatchLifetime, cancelDispatch)
	defer afterDispatch()
	writerDone := make(chan error, 1)
	go func() {
		err := s.dispatchRequests(dispatchCtx, peer)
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
		if err := s.receiveExecution(ctx, peer, frame); err != nil {
			return err
		}
	}
}

type executionPolicyError string

func (e executionPolicyError) Error() string { return string(e) }

func (s *ExecutionScheduler) receiveExecution(ctx context.Context, peer *executionPeer, frame p.Frame) error {
	switch message := frame.Message.(type) {
	case *p.WorkspacePrepared:
		if err := s.projects.AcceptWorkspaceResult(ctx, frame.ID, *message); err != nil {
			return fmt.Errorf("%w: %v", executionPolicyError("Workspace result does not match a persisted request"), err)
		}
	case *p.ProjectPrepared:
		if err := s.projects.AcceptProjectLocationResult(ctx, frame.ID, *message); err != nil {
			return fmt.Errorf("%w: %v", executionPolicyError("Project directory result does not match a persisted request"), err)
		}
	case *p.LocalResultReady:
		if err := s.projects.AcceptPendingResult(ctx, frame.ID, *message); err != nil {
			return fmt.Errorf("apply pending execution result: %w", err)
		}
	case *p.Receipt, *p.Event, *p.ExecutionIssue:
		if err := s.projects.AcceptExecutionFact(ctx, frame.ID, message); err != nil {
			return fmt.Errorf("%w: %v", executionPolicyError("Execution fact does not match a persisted command"), err)
		}
	case *p.AgentPostRequest:
		result, err := s.projects.AcceptPostRequest(ctx, frame.ID, *message)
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

func (s *ExecutionScheduler) dispatchRequests(ctx context.Context, peer *executionPeer) error {
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	// Stop starting dispatch work when the link closes. Let an in-flight
	// SQLite operation finish before the service releases the store.
	storeCtx := context.WithoutCancel(ctx)
	sent := map[string]time.Time{}
	for ctx.Err() == nil {
		if s.execution.Load() == peer {
			locations, err := s.projects.PendingProjectLocations(storeCtx)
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
				ready, err := s.projects.MarkProjectLocationDispatched(storeCtx, request)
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
			requests, err := s.projects.PendingWorkspaceRequests(storeCtx)
			if err != nil {
				return err
			}
			for _, request := range requests {
				last := sent[request.CommandID]
				pending[request.CommandID] = last
				if !last.IsZero() && time.Since(last) < 5*time.Second {
					continue
				}
				ready, err := s.projects.MarkWorkspaceDispatched(storeCtx, request)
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
			if err := s.dispatchRuns(ctx, peer); err != nil {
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
