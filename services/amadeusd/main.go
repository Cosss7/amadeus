package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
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
	if len(os.Args) > 1 && os.Args[1] == "read-thread" {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		os.Exit(posttool.RunReadThread(ctx, os.Args[2:], os.Getenv, os.Stdout, os.Stderr))
	}
	var options startup.Options
	flag.StringVar(&options.File, "config", "", "Amadeus configuration (default .amadeus/config.yaml)")
	flag.StringVar(&options.Addr, "addr", "", "Local Web address")
	flag.StringVar(&options.DB, "db", "", "Local database path")
	flag.StringVar(&options.WorkDir, "work-dir", "", "Override the local work directory root")
	flag.StringVar(&options.NodeExecutable, "node-executable", "", "Node.js executable for the dsh entry point")
	managed := flag.Bool("managed", false, "Read configuration from the launcher pipe and stop when it closes")
	resolve := flag.Bool("resolve-config", false, "Write the resolved configuration as JSON and exit")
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
	var launcherDone chan error
	if *managed {
		if flag.NFlag() != 1 {
			log.Fatal("Managed startup receives configuration only from the launcher")
		}
		decoder := json.NewDecoder(os.Stdin)
		decoder.DisallowUnknownFields()
		if err := decoder.Decode(&config); err != nil {
			log.Fatalf("read launcher startup configuration: %v", err)
		}
		if err := config.Validate(); err != nil {
			log.Fatal(err)
		}
		launcherDone = make(chan error, 1)
		go func() {
			_, err := io.Copy(io.Discard, os.Stdin)
			if err != nil {
				err = fmt.Errorf("wait for launcher pipe to close: %w", err)
			}
			launcherDone <- err
		}()
	} else {
		var err error
		config, err = startup.Load(options)
		if err != nil {
			log.Fatal(err)
		}
		if *resolve {
			if err := json.NewEncoder(os.Stdout).Encode(config); err != nil {
				log.Fatal(err)
			}
			return
		}
	}
	if err := runLocal(ctx, config, launcherDone); err != nil && !errors.Is(err, context.Canceled) {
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
