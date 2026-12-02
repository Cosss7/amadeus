package adapter

import (
	"context"
	"fmt"

	"github.com/Cosss7/amadeus/packages/startup"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/codex"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/dsh"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/fake"
	"gopkg.in/yaml.v3"
)

type Config struct {
	Codex CodexConfig `yaml:"codex"`
	DSH   DSHConfig   `yaml:"dsh"`
}

type CodexConfig struct {
	Command       startup.Command `yaml:"command"`
	Home          string          `yaml:"home"`
	NetworkAccess networkAccess   `yaml:"networkAccess"`
}

type DSHConfig struct {
	Command  startup.Command `yaml:"command"`
	Profile  *string         `yaml:"profile"`
	Provider string          `yaml:"provider"`
	Home     *string         `yaml:"home"`
}

type networkAccess bool

func (access *networkAccess) UnmarshalYAML(node *yaml.Node) error {
	if node.ShortTag() != "!!bool" {
		return &yaml.TypeError{Errors: []string{fmt.Sprintf("line %d: networkAccess requires a boolean", node.Line)}}
	}
	return node.Decode((*bool)(access))
}

func New(ctx context.Context, config Config, launch LaunchContext) (*Adapter, error) {
	codexDriver, err := codex.New(codex.Options{
		Command: config.Codex.Command, Home: config.Codex.Home, NetworkAccess: bool(config.Codex.NetworkAccess),
	}, launch)
	if err != nil {
		return nil, fmt.Errorf("drivers.codex: %w", err)
	}
	dshDriver, err := dsh.New(dsh.Config(config.DSH), launch)
	if err != nil {
		return nil, fmt.Errorf("drivers.dsh: %w", err)
	}
	return NewWithDrivers(ctx, fake.NewScripted(), codexDriver, dshDriver)
}
