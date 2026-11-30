package main

import (
	"context"
	"fmt"
	"log"
	"sync"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/packages/startup"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/codex"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/dsh"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/fake"
)

func localEngines(ctx context.Context, configs engineConfigs, source startup.EngineSource) (*engine.Registry, []p.EngineRegistration, error) {
	codexDriver, err := codex.New(configs.Codex, source)
	if err != nil {
		return nil, nil, fmt.Errorf("engines.codex: %w", err)
	}
	dshDriver, err := dsh.New(configs.DSH, source)
	if err != nil {
		return nil, nil, fmt.Errorf("engines.dsh: %w", err)
	}
	drivers := []engine.Driver{fake.NewScripted(), codexDriver, dshDriver}
	registry := &engine.Registry{}
	reports := make([]p.EngineRegistration, 0, len(drivers))
	for _, driver := range drivers {
		if err := registry.Register(driver); err != nil {
			return nil, nil, err
		}
		reports = append(reports, probeEngine(ctx, driver))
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
