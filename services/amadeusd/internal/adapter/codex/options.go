package codex

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/packages/startup"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter"
	"gopkg.in/yaml.v3"
)

type Options struct {
	Command       startup.Command `yaml:"command"`
	Home          string          `yaml:"home"`
	NetworkAccess networkAccess   `yaml:"networkAccess"`
}

type networkAccess bool

func (access *networkAccess) UnmarshalYAML(node *yaml.Node) error {
	if node.ShortTag() != "!!bool" {
		return &yaml.TypeError{Errors: []string{fmt.Sprintf("line %d: networkAccess requires a boolean", node.Line)}}
	}
	return node.Decode((*bool)(access))
}

func New(options Options, launch adapter.LaunchContext) (adapter.Driver, error) {
	if len(options.Command) > 0 {
		if strings.TrimSpace(options.Command[0]) == "" {
			return nil, errors.New("command requires an executable as its first entry")
		}
		options.Command = slices.Clone(options.Command)
		options.Command[0] = startup.ResolveExecutable(launch.FileDir, options.Command[0])
	} else if !launch.DisableDiscovery {
		if executable, err := exec.LookPath("codex"); err == nil {
			options.Command = []string{executable, "app-server"}
		}
	}
	if options.Home != "" {
		options.Home = startup.ResolvePath(launch.FileDir, options.Home)
	} else if len(options.Command) > 0 {
		options.Home = startup.ResolvePath(launch.WorkingDir, os.Getenv("CODEX_HOME"))
		if options.Home == "" {
			home, err := os.UserHomeDir()
			if err != nil {
				return nil, fmt.Errorf("resolve Codex home: %w", err)
			}
			options.Home = filepath.Join(home, ".codex")
		}
	}
	if len(options.Command) > 0 && !filepath.IsAbs(options.Home) {
		return nil, errors.New("a configured Codex command requires an absolute, resolved home")
	}
	return &Driver{options: options}, nil
}

func (d *Driver) RegistrationChoices() adapter.RegistrationChoices {
	choices := d.registration
	choices.SupportsReasoningEffort = true
	return choices
}

func (d *Driver) ValidateRegistration(model string, options p.EngineOptions) error {
	if model == "" {
		model = d.registration.DefaultModel
	}
	if err := validateSessionOptions(options); err != nil {
		return err
	}
	effort := string(options.ReasoningEffort)
	for _, entry := range d.registration.Models {
		if effort != "" && entry.ID == model && !slices.Contains(entry.ReasoningEfforts, effort) {
			return errors.New("所选模型不支持此推理强度")
		}
	}
	return nil
}

func validateSessionOptions(options p.EngineOptions) error {
	if options.Profile != "" {
		return errors.New("不支持的 Codex 选项：profile")
	}
	return options.Validate()
}

func (d *Driver) RouterRegistrationChoices() adapter.RegistrationChoices {
	return d.RegistrationChoices()
}

func (d *Driver) ValidateRouterRegistration(model string, options p.EngineOptions) error {
	return d.ValidateRegistration(model, options)
}
