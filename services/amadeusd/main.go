package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"log"
	"os"
	"os/signal"
	"syscall"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/packages/startup"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/dsh"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/fake"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/posttool"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/process"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/runtime"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "post" {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		os.Exit(posttool.Run(ctx, os.Args[2:], os.Getenv, os.Stdin, os.Stdout, os.Stderr))
	}
	var options startup.Options
	flag.StringVar(&options.File, "config", "", "YAML deployment configuration (default .amadeus/config.yaml)")
	flag.StringVar(&options.NodeDatabase, "db", "", "Override the node journal path")
	flag.StringVar(&options.WorkDir, "work-dir", "", "Override the node's local root")
	flag.StringVar(&options.Engine, "engine", "", "Override the startup engine (fake or dsh)")
	managed := flag.Bool("managed", false, "Read startup configuration and runtime commands from the launcher pipe")
	checkEnvironment := flag.Bool("check-environment", false, "Check operating-system execution identity without opening configuration or starting an engine")
	flag.Parse()
	if *checkEnvironment {
		if err := process.CheckExecutionIdentity(); err != nil {
			log.Fatal(err)
		}
		return
	}
	var config startup.Node
	var control *json.Decoder
	if *managed {
		if options.File != "" || options.NodeDatabase != "" || options.WorkDir != "" || options.Engine != "" {
			log.Fatal("managed startup receives configuration only from the launcher")
		}
		control = json.NewDecoder(os.Stdin)
		control.DisallowUnknownFields()
		var err error
		config, err = receiveStartup(control)
		if err != nil {
			log.Fatal(err)
		}
	} else {
		loaded, err := startup.Load(options)
		if err != nil {
			log.Fatalf("Read amadeusd configuration: %v", err)
		}
		config = loaded.Node
	}
	if err := config.Validate(false); err != nil {
		log.Fatalf("Read amadeusd configuration: %v", err)
	}
	var dshOptions dsh.Options
	if config.Engine == "dsh" {
		if err := process.CheckExecutionIdentity(); err != nil {
			log.Fatal(err)
		}
		dshOptions = dsh.Options(config.Dsh)
	}
	registry := &engine.Registry{}
	var engines []p.EngineRegistration
	for _, driver := range []engine.Driver{fake.NewScripted(), &dsh.Driver{Options: dshOptions}} {
		if err := registry.Register(driver); err != nil {
			log.Fatal(err)
		}
		engines = append(engines, probeEngine(context.Background(), driver))
	}
	node, err := runtime.New(runtime.Config{
		NodeID: config.NodeID, Name: config.Name, URL: config.URL, Token: config.Token,
		Database: config.Database, MaxConcurrent: config.MaxConcurrent, GitBin: config.GitBin,
		Roots: config.Roots, Projects: projectAuthorizations(config.Projects),
	}, registry, engines)
	if err != nil {
		log.Fatalf("Initialize amadeusd: %v", err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	var controlDone chan error
	if control != nil {
		controlDone = make(chan error, 1)
		go func() { controlDone <- receiveControl(control, node.UpdateAuthorization) }()
	} else {
		go watchAuthorization(ctx, options, config, node.UpdateAuthorization)
	}
	log.Printf("amadeusd %s connecting to control plane", config.NodeID)
	linkCtx, cancelLink := context.WithCancel(context.Background())
	linkDone := make(chan error, 1)
	go func() { linkDone <- node.Run(linkCtx) }()
	var runErr error
	var controlErr error
	linkStopped := false
	select {
	case <-ctx.Done():
	case controlErr = <-controlDone:
		stop()
	case runErr = <-linkDone:
		linkStopped = true
		stop()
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
	if controlErr != nil {
		log.Printf("amadeusd launcher control: %v", controlErr)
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
