package main

import (
	"context"
	"fmt"

	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/codex"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/dsh"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/fake"
)

type adapterConfig struct {
	Codex  codex.Options `yaml:"codex"`
	DSH    dsh.Config    `yaml:"dsh"`
	launch adapter.LaunchContext
}

func newAdapter(ctx context.Context, config adapterConfig) (*adapter.Adapter, error) {
	codexDriver, err := codex.New(config.Codex, config.launch)
	if err != nil {
		return nil, fmt.Errorf("engines.codex: %w", err)
	}
	dshDriver, err := dsh.New(config.DSH, config.launch)
	if err != nil {
		return nil, fmt.Errorf("engines.dsh: %w", err)
	}
	return adapter.New(ctx, fake.NewScripted(), codexDriver, dshDriver)
}
