package runtime

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
)

// RunLocal transfers commands and facts until the service closes the link.
// Quiesce can run while the link continues to drain persisted facts.
func (r *Runtime) RunLocal(lifetime context.Context, link p.Link) (linkErr error) {
	ctx, cancel := context.WithCancel(lifetime)
	defer cancel()
	write := func(frame p.Frame) error {
		callCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		return link.Write(callCtx, frame)
	}
	r.mu.Lock()
	registration := r.registration
	registration.Engines = slices.Clone(registration.Engines)
	r.mu.Unlock()
	frame, err := p.NewFrame(newID(), registration)
	if err != nil {
		return err
	}
	if err := write(frame); err != nil {
		return err
	}

	readerDone := make(chan error, 1)
	go func() {
		err := r.readExecutionLink(ctx, link)
		cancel()
		readerDone <- err
	}()
	defer func() {
		cancel()
		if err := <-readerDone; lifetime.Err() == nil && errors.Is(linkErr, context.Canceled) {
			linkErr = err
		}
	}()

	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		frames, err := r.journal.pending()
		if err != nil {
			return err
		}
		for _, frame := range frames {
			if err := write(frame); err != nil {
				return err
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-r.wake:
		case <-ticker.C:
			heartbeat, err := p.NewFrame(newID(), p.Heartbeat{NodeID: r.config.NodeID})
			if err != nil {
				return err
			}
			if err := write(heartbeat); err != nil {
				return err
			}
		}
	}
}

func (r *Runtime) readExecutionLink(ctx context.Context, link p.Link) error {
	for {
		frame, err := link.Read(ctx)
		if err != nil {
			return err
		}
		// A command racing with quiesce stays pending for the next startup.
		// Continue accepting acknowledgments for facts obtained while draining.
		if err := r.Handle(ctx, frame.Message); err != nil && !errors.Is(err, engine.ErrClosed) {
			return fmt.Errorf("command rejected: %w", err)
		}
	}
}
