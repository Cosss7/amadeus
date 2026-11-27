package main

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/packages/startup"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/app"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/app/project"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/dsh"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/fake"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/executor"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/localdb"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/process"
)

//go:embed web
var webFS embed.FS

func runLocal(ctx context.Context, config startup.Config, control <-chan error, roots <-chan []string) (result error) {
	database, err := localdb.Open(config.Database, project.InitSchema, executor.InitSchema)
	if err != nil {
		return fmt.Errorf("open Amadeus local database: %w", err)
	}
	defer func() { result = errors.Join(result, database.Close()) }()
	static, err := fs.Sub(webFS, "web")
	if err != nil {
		return err
	}
	registry, engines, err := localEngines(ctx, dsh.Options(config.Execution.Dsh))
	if err != nil {
		return err
	}
	events := app.NewEventStream()
	projects := project.New(database.DB, registry, events.Publish)
	execution, err := executor.NewWithDatabase(executor.Config{
		MaxConcurrent: config.Execution.MaxConcurrent, GitBin: config.Execution.GitBin, Roots: config.Execution.Roots,
	}, registry, engines, database.DB)
	if err != nil {
		return err
	}
	defer func() { result = errors.Join(result, execution.Close()) }()
	execution.SetThreadToolHandler(projects.HandleThreadTool)
	if err := projects.RecoverLocalRuns(ctx); err != nil {
		return fmt.Errorf("recover local runs: %w", err)
	}
	listener, err := net.Listen("tcp", config.Addr)
	if err != nil {
		return err
	}
	defer listener.Close()

	linkCtx, cancelLink := context.WithCancel(context.Background())
	defer cancelLink()
	dispatchCtx, pauseDispatch := context.WithCancel(linkCtx)
	defer pauseDispatch()
	left, right := p.NewLocalLink()
	defer left.Close()
	linkDone := make(chan error, 2)
	go func() {
		linkDone <- app.RunExecution(linkCtx, dispatchCtx, projects, left, execution.ObserveRuns, config.Execution.MaxConcurrent, engines)
	}()
	go func() { linkDone <- execution.Serve(linkCtx, right) }()
	server := &http.Server{
		Handler:           app.NewHandler(static, projects, registry, events, engines),
		ReadHeaderTimeout: 5 * time.Second,
	}
	serverDone := make(chan error, 1)
	go func() { serverDone <- server.Serve(listener) }()
	log.Printf("Amadeus listening on http://%s; local database: %s", listener.Addr(), config.Database)

	for stopping, exited := false, 0; ; {
		select {
		case <-ctx.Done():
			stopping = true
		case err := <-control:
			result, stopping = err, true
		case err := <-serverDone:
			result, stopping = err, true
		case err := <-linkDone:
			if err == nil {
				err = errors.New("local execution link stopped unexpectedly")
			}
			result, stopping, exited = err, true, 1
		case allowed, open := <-roots:
			if !open {
				roots = nil
				continue
			}
			if err := execution.UpdateAuthorization(allowed); err != nil {
				log.Printf("Update local authorization: %v", err)
			}
		}
		if !stopping {
			continue
		}
		pauseDispatch()
		events.Close()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		if err := server.Shutdown(shutdownCtx); err != nil {
			result = errors.Join(result, err, server.Close())
		}
		cancel()
		// Close reports the quiesce error after the link has finished flushing.
		_ = execution.Quiesce()
		if exited == 0 {
			flushCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			if err := execution.Flush(flushCtx); err != nil {
				log.Printf("Pending execution facts retained for restart: %v", err)
			}
			cancel()
		}
		cancelLink()
		for ; exited < 2; exited++ {
			<-linkDone
		}
		return result
	}
}

func localEngines(ctx context.Context, dshOptions dsh.Options) (*engine.Registry, []p.EngineRegistration, error) {
	if len(dshOptions.Command) > 0 {
		if err := process.CheckExecutionIdentity(); err != nil {
			return nil, nil, err
		}
	}
	registry := &engine.Registry{}
	var engines []p.EngineRegistration
	for _, driver := range []engine.Driver{fake.NewScripted(), &dsh.Driver{Options: dshOptions}} {
		if err := registry.Register(driver); err != nil {
			return nil, nil, err
		}
		engines = append(engines, probeEngine(ctx, driver))
	}
	return registry, engines, nil
}
