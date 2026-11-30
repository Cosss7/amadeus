package main

import (
	"context"
	"fmt"

	"github.com/Cosss7/amadeus/packages/startup"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/codex"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/dsh"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/fake"
)

func newAdapter(ctx context.Context, configs engineConfigs, source startup.EngineSource) (*adapter.Adapter, error) {
	codexDriver, err := codex.New(configs.Codex, source)
	if err != nil {
		return nil, fmt.Errorf("engines.codex: %w", err)
	}
	dshDriver, err := dsh.New(configs.DSH, source)
	if err != nil {
		return nil, fmt.Errorf("engines.dsh: %w", err)
	}
	return adapter.New(ctx, fake.NewScripted(), codexDriver, dshDriver)
}
