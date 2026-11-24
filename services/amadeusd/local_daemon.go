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
	"os"
	"path/filepath"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/packages/startup"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/collaboration"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/dsh"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/fake"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/filelock"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/process"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/runtime"
)

//go:embed web
var webFS embed.FS

func runLocal(ctx context.Context, config startup.Config, control <-chan error, roots <-chan []string) (result error) {
	if config.Database != ":memory:" {
		if err := os.MkdirAll(filepath.Dir(config.Database), 0700); err != nil {
			return err
		}
		lock, err := filelock.Acquire(config.Database + ".lock")
		if err != nil {
			return fmt.Errorf("lock project database %q: %w", config.Database, err)
		}
		defer lock.Close()
	}
	static, err := fs.Sub(webFS, "web")
	if err != nil {
		return err
	}
	api, err := collaboration.OpenLocal(ctx, config.Database)
	if err != nil {
		return fmt.Errorf("open local project store: %w", err)
	}
	defer func() { result = errors.Join(result, api.Close()) }()
	listener, err := net.Listen("tcp", config.Addr)
	if err != nil {
		return err
	}
	defer listener.Close()
	node, err := newExecutor(ctx, config.Execution)
	if err != nil {
		return err
	}
	defer func() { result = errors.Join(result, node.Close()) }()

	linkCtx, cancelLink := context.WithCancel(context.Background())
	defer cancelLink()
	dispatchCtx, pauseDispatch := context.WithCancel(linkCtx)
	defer pauseDispatch()
	left, right := p.NewLocalLink()
	defer left.Close()
	linkDone := make(chan error, 2)
	go func() { linkDone <- api.RunLocal(linkCtx, dispatchCtx, collaboration.LocalNodeID, left) }()
	go func() { linkDone <- node.RunLocal(linkCtx, right) }()
	server := &http.Server{Handler: api.Handler(static), ReadHeaderTimeout: 5 * time.Second}
	serverDone := make(chan error, 1)
	go func() { serverDone <- server.Serve(listener) }()
	log.Printf("Amadeus listening on http://%s; project database: %s", listener.Addr(), config.Database)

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
			if err := node.UpdateAuthorization(allowed, nil); err != nil {
				log.Printf("Update local authorization: %v", err)
			}
		}
		if !stopping {
			continue
		}
		pauseDispatch()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		if err := server.Shutdown(shutdownCtx); err != nil {
			result = errors.Join(result, err, server.Close())
		}
		cancel()
		// Close reports the quiesce error after the link has finished flushing.
		_ = node.Quiesce()
		if exited == 0 {
			flushCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			if err := node.Flush(flushCtx); err != nil {
				log.Printf("Unacknowledged execution facts retained for restart: %v", err)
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

func newExecutor(ctx context.Context, config startup.Execution) (*runtime.Runtime, error) {
	var dshOptions dsh.Options
	if config.Engine == "dsh" {
		if err := process.CheckExecutionIdentity(); err != nil {
			return nil, err
		}
		dshOptions = dsh.Options(config.Dsh)
	}
	registry := &engine.Registry{}
	var engines []p.EngineRegistration
	for _, driver := range []engine.Driver{fake.NewScripted(), &dsh.Driver{Options: dshOptions}} {
		if err := registry.Register(driver); err != nil {
			return nil, err
		}
		engines = append(engines, probeEngine(ctx, driver))
	}
	return runtime.New(runtime.Config{
		NodeID: collaboration.LocalNodeID, Name: "本机", Database: config.Database,
		MaxConcurrent: config.MaxConcurrent, GitBin: config.GitBin, Roots: config.Roots,
	}, registry, engines)
}
