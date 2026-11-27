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

type executionScheduler struct {
	projects           *project.Service
	maxConcurrent      int
	engines            []p.EngineRegistration
	link               p.Link
	observe            observeRuns
	lastReconciliation time.Time
	stopSent           map[string]time.Time
}

type observeRuns func(context.Context, []string) ([]p.Observation, error)

// RunExecution dispatches work from the recovered store and accepts durable
// execution facts. Dispatch can stop while the executor flushes its facts.
func RunExecution(lifetime, dispatchLifetime context.Context, projects *project.Service, link p.Link, observe observeRuns, maxConcurrent int, engines []p.EngineRegistration) (linkErr error) {
	scheduler := &executionScheduler{
		projects: projects, link: link, observe: observe, maxConcurrent: maxConcurrent, engines: engines,
	}
	ctx, cancel := context.WithCancel(lifetime)
	defer cancel()
	defer func() {
		markCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if err := projects.MarkExecutionsUncertain(markCtx); err != nil {
			log.Printf("mark pending executions uncertain: %v", err)
		}
	}()

	dispatchCtx, cancelDispatch := context.WithCancel(ctx)
	afterDispatch := context.AfterFunc(dispatchLifetime, cancelDispatch)
	defer afterDispatch()
	writerDone := make(chan error, 1)
	go func() {
		err := scheduler.dispatchRequests(dispatchCtx)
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
		if err := scheduler.receiveExecution(ctx, frame); err != nil {
			return err
		}
	}
}

type executionPolicyError string

func (e executionPolicyError) Error() string { return string(e) }

func (s *executionScheduler) receiveExecution(ctx context.Context, frame p.Frame) error {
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
		return writeExecution(ctx, s.link, "agent-post-result-"+message.RequestID, result)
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

func (s *executionScheduler) dispatchRequests(ctx context.Context) error {
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	// Stop starting dispatch work when the link closes. Let an in-flight
	// SQLite operation finish before the service releases the store.
	storeCtx := context.WithoutCancel(ctx)
	sent := map[string]time.Time{}
	for ctx.Err() == nil {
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
			if err := writeExecution(ctx, s.link, request.CommandID, request); err != nil {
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
			if err := writeExecution(ctx, s.link, request.CommandID, request); err != nil {
				return err
			}
			pending[request.CommandID] = time.Now()
		}
		sent = pending
		if err := s.dispatchRuns(ctx); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
	return ctx.Err()
}
