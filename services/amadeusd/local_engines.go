package main

import (
	"context"
	"fmt"

	"github.com/Cosss7/amadeus/packages/startup"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/codex"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/dsh"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/fake"
)

func localEngineAdapter(ctx context.Context, configs engineConfigs, source startup.EngineSource) (*engine.Adapter, error) {
	codexDriver, err := codex.New(configs.Codex, source)
	if err != nil {
		return nil, fmt.Errorf("engines.codex: %w", err)
	}
	dshDriver, err := dsh.New(configs.DSH, source)
	if err != nil {
		return nil, fmt.Errorf("engines.dsh: %w", err)
	}
	return engine.NewAdapter(ctx, fake.NewScripted(), codexDriver, dshDriver)
}
