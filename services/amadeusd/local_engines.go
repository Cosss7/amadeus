package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"maps"
	"slices"
	"sync"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/packages/startup"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/codex"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/dsh"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/fake"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/process"
)

type engineFactory struct {
	resolve func(json.RawMessage, startup.EngineSource) (json.RawMessage, error)
	create  func(json.RawMessage) (engine.Driver, error)
}

// The daemon is the composition root for external engine adapters.
var localEngineFactories = map[string]engineFactory{
	"codex": {resolve: codex.ResolveOptions, create: codex.New},
	"dsh":   {resolve: dsh.ResolveOptions, create: dsh.New},
}

func checkEngineIDs(configs startup.EngineConfigs) error {
	for _, id := range slices.Sorted(maps.Keys(configs)) {
		if _, ok := localEngineFactories[id]; !ok {
			return fmt.Errorf("engines.%s: unsupported engine", id)
		}
	}
	return nil
}

func resolveLocalEngines(config *startup.Config) error {
	if err := checkEngineIDs(config.Engines); err != nil {
		return err
	}
	resolved := make(startup.EngineConfigs, len(localEngineFactories))
	for _, id := range slices.Sorted(maps.Keys(localEngineFactories)) {
		options, err := localEngineFactories[id].resolve(config.Engines[id], config.EngineSource)
		if err != nil {
			return fmt.Errorf("engines.%s: %w", id, err)
		}
		resolved[id] = options
	}
	config.Engines = resolved
	return nil
}

func localEngines(ctx context.Context, configs startup.EngineConfigs) (*engine.Registry, []p.EngineRegistration, error) {
	if err := checkEngineIDs(configs); err != nil {
		return nil, nil, err
	}
	registry := &engine.Registry{}
	builtin := fake.NewScripted()
	if err := registry.Register(builtin); err != nil {
		return nil, nil, err
	}
	reports := []p.EngineRegistration{probeEngine(ctx, builtin)}
	checkIdentity := false
	for _, id := range slices.Sorted(maps.Keys(localEngineFactories)) {
		driver, err := localEngineFactories[id].create(configs[id])
		if err != nil {
			return nil, nil, fmt.Errorf("engines.%s: %w", id, err)
		}
		if driver.Definition().ID != id {
			return nil, nil, fmt.Errorf("engines.%s: factory returned driver %q", id, driver.Definition().ID)
		}
		if err := registry.Register(driver); err != nil {
			return nil, nil, err
		}
		report := probeEngine(ctx, driver)
		reports = append(reports, report)
		checkIdentity = checkIdentity || report.Available
	}
	if checkIdentity {
		if err := process.CheckExecutionIdentity(); err != nil {
			return nil, nil, err
		}
		var discoveries sync.WaitGroup
		for _, report := range reports {
			if !report.Available {
				continue
			}
			registration, _ := registry.Registration(report.ID)
			if discovery, ok := registration.(engine.RegistrationDiscovery); ok {
				discoveries.Go(func() {
					if err := discovery.DiscoverRegistration(ctx); err != nil {
						log.Printf("read %s registration choices: %v", report.ID, err)
					}
				})
			}
		}
		discoveries.Wait()
	}
	return registry, reports, nil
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
