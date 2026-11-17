package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"log"
	"os"
	"os/signal"
	"reflect"
	"syscall"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/dsh"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/fake"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/posttool"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/process"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/runtime"
)

type fileConfig struct {
	runtime.Config
	Dsh          dsh.Options `json:"dsh"`
	AutoProjects bool        `json:"autoProjects,omitempty"`
	Stopping     bool        `json:"stopping,omitempty"`
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "post" {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		os.Exit(posttool.Run(ctx, os.Args[2:], os.Getenv, os.Stdin, os.Stdout, os.Stderr))
	}
	configPath := flag.String("config", ".amadeus/amadeusd.json", "Local node configuration (includes private enrollment token)")
	checkEnvironment := flag.Bool("check-environment", false, "Check operating-system execution identity without opening configuration or starting an engine")
	flag.Parse()
	if *checkEnvironment {
		if err := process.CheckExecutionIdentity(); err != nil {
			log.Fatal(err)
		}
		return
	}
	file, err := os.Open(*configPath)
	if err != nil {
		log.Fatal(err)
	}
	var config fileConfig
	decoder := json.NewDecoder(file)
	decoder.DisallowUnknownFields()
	err = decoder.Decode(&config)
	file.Close()
	if err != nil {
		log.Fatalf("Read amadeusd configuration: %v", err)
	}
	if len(config.Dsh.Command) > 0 {
		if err := process.CheckExecutionIdentity(); err != nil {
			log.Fatal(err)
		}
	}
	registry := &engine.Registry{}
	var engines []p.EngineRegistration
	for _, driver := range []engine.Driver{fake.NewScripted(), &dsh.Driver{Options: config.Dsh}} {
		if err := registry.Register(driver); err != nil {
			log.Fatal(err)
		}
		engines = append(engines, probeEngine(context.Background(), driver))
	}
	node, err := runtime.New(config.Config, registry, engines)
	if err != nil {
		log.Fatalf("Initialize amadeusd: %v", err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		ticker := time.NewTicker(500 * time.Millisecond)
		defer ticker.Stop()
		var seen string
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
			data, err := os.ReadFile(*configPath)
			if err != nil || string(data) == seen {
				continue
			}
			seen = string(data)
			var next fileConfig
			decoder := json.NewDecoder(bytes.NewReader(data))
			decoder.DisallowUnknownFields()
			if err := decoder.Decode(&next); err != nil {
				log.Printf("Read updated authorization: %v", err)
				continue
			}
			if next.Stopping {
				stop()
				return
			}
			if next.NodeID != config.NodeID || next.Name != config.Name || next.URL != config.URL || next.Token != config.Token || next.Database != config.Database || next.MaxConcurrent != config.MaxConcurrent || !reflect.DeepEqual(next.Dsh, config.Dsh) {
				log.Printf("Node identity, connection or engine launch changes require a restart")
				continue
			}
			if err := node.UpdateAuthorization(next.Roots, next.Projects); err != nil {
				log.Printf("Update local authorization: %v", err)
			}
		}
	}()
	log.Printf("amadeusd %s connecting to control plane", config.NodeID)
	linkCtx, cancelLink := context.WithCancel(context.Background())
	linkDone := make(chan error, 1)
	go func() { linkDone <- node.Run(linkCtx) }()
	var runErr error
	linkStopped := false
	select {
	case <-ctx.Done():
	case runErr = <-linkDone:
		linkStopped = true
	}
	unpersistedFacts := false
	if err := node.Quiesce(); err != nil {
		log.Printf("Stop local execution: %v", err)
		unpersistedFacts = errors.Is(err, runtime.ErrUnpersistedFacts)
	}
	if !linkStopped {
		flushCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		if err := node.Flush(flushCtx); err != nil {
			log.Printf("Unacknowledged facts retained for reconnect: %v", err)
		}
		cancel()
	}
	cancelLink()
	if !linkStopped {
		runErr = <-linkDone
	}
	if err := node.Close(); err != nil {
		log.Printf("amadeusd cleanup: %v", err)
		unpersistedFacts = unpersistedFacts || errors.Is(err, runtime.ErrUnpersistedFacts)
	}
	if runErr != nil && !errors.Is(runErr, context.Canceled) {
		log.Printf("amadeusd stopped: %v", runErr)
		os.Exit(1)
	}
	if unpersistedFacts {
		os.Exit(1)
	}
}

func probeEngine(ctx context.Context, driver engine.Driver) p.EngineRegistration {
	definition := driver.Definition()
	probe, err := driver.Probe(ctx, p.SessionConfig{EngineID: definition.ID, Cwd: "."})
	registration := p.EngineRegistration{ID: definition.ID, Version: probe.Version, Capabilities: probe.Capabilities, Available: probe.Available, Diagnostic: probe.Diagnostic}
	if err != nil {
		registration.Available = false
		registration.Diagnostic = err.Error()
		registration.Capabilities = definition.Capabilities
	}
	return registration
}
