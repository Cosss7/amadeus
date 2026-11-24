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
	"github.com/Cosss7/amadeus/services/amadeusd/internal/posttool"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/process"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "post" {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		os.Exit(posttool.Run(ctx, os.Args[2:], os.Getenv, os.Stdin, os.Stdout, os.Stderr))
	}
	var options startup.Options
	flag.StringVar(&options.File, "config", "", "Amadeus configuration (default .amadeus/config.yaml)")
	flag.StringVar(&options.Addr, "addr", "", "Local Web address")
	flag.StringVar(&options.DB, "db", "", "Project database path")
	flag.StringVar(&options.NodeDatabase, "node-db", "", "Execution database path")
	flag.StringVar(&options.WorkDir, "work-dir", "", "Override the local work directory root")
	flag.StringVar(&options.Engine, "engine", "", "Override the startup engine (fake or dsh)")
	flag.StringVar(&options.NodeExecutable, "node-executable", "", "Node.js executable for the dsh entry point")
	managed := flag.Bool("managed", false, "Read configuration and runtime commands from the launcher pipe")
	resolve := flag.Bool("resolve-config", false, "Write the resolved configuration as JSON and exit")
	resolveAuthorization := flag.Bool("resolve-authorization", false, "Write the resolved execution roots as JSON and exit")
	checkEnvironment := flag.Bool("check-environment", false, "Check operating-system execution identity and exit")
	flag.Parse()
	if flag.NArg() != 0 {
		log.Fatal("Unexpected positional arguments")
	}
	if *checkEnvironment {
		if flag.NFlag() != 1 {
			log.Fatal("-check-environment cannot be combined with other options")
		}
		if err := process.CheckExecutionIdentity(); err != nil {
			log.Fatal(err)
		}
		return
	}

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	var config startup.Config
	var control chan error
	roots := make(chan []string, 1)
	if *managed {
		if flag.NFlag() != 1 {
			log.Fatal("Managed startup receives configuration only from the launcher")
		}
		decoder := json.NewDecoder(os.Stdin)
		decoder.DisallowUnknownFields()
		var err error
		config, err = receiveStartup(decoder)
		if err != nil {
			log.Fatal(err)
		}
		control = make(chan error, 1)
		go func() { control <- receiveControl(ctx, decoder, roots) }()
	} else {
		options.AuthorizationOnly = *resolveAuthorization
		var err error
		config, err = startup.Load(options)
		if err != nil {
			log.Fatal(err)
		}
	}
	if !*resolveAuthorization {
		if err := config.Validate(); err != nil {
			log.Fatal(err)
		}
	}
	if *resolve || *resolveAuthorization {
		if err := json.NewEncoder(os.Stdout).Encode(config); err != nil {
			log.Fatal(err)
		}
		return
	}
	if !*managed {
		go watchAuthorization(ctx, options, config.Execution.Roots, roots)
	}
	if err := runLocal(ctx, config, control, roots); err != nil && !errors.Is(err, context.Canceled) {
		log.Fatalf("amadeusd: %v", err)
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
