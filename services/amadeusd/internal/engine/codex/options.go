package codex

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"

	"github.com/Cosss7/amadeus/packages/startup"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"gopkg.in/yaml.v3"
)

const reasoningEffort = "reasoningEffort"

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

func New(options Options, source startup.EngineSource) (engine.Driver, error) {
	if len(options.Command) > 0 {
		if strings.TrimSpace(options.Command[0]) == "" {
			return nil, errors.New("command requires an executable as its first entry")
		}
		options.Command = slices.Clone(options.Command)
		options.Command[0] = startup.ResolveExecutable(source.FileDir, options.Command[0])
	} else if !source.DisableDiscovery {
		if executable, err := exec.LookPath("codex"); err == nil {
			options.Command = []string{executable, "app-server"}
		}
	}
	if options.Home != "" {
		options.Home = startup.ResolvePath(source.FileDir, options.Home)
	} else if len(options.Command) > 0 {
		options.Home = startup.ResolvePath(source.WorkingDir, os.Getenv("CODEX_HOME"))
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

func (d *Driver) RegistrationChoices() engine.RegistrationChoices {
	choices := d.registration
	choices.SupportsReasoningEffort = true
	return choices
}

func (d *Driver) ValidateRegistration(model string, options map[string]json.RawMessage) error {
	if model == "" {
		model = d.registration.DefaultModel
	}
	effort, err := parseOptions(options)
	if err != nil {
		return err
	}
	for _, entry := range d.registration.Models {
		if effort != "" && entry.ID == model && !slices.Contains(entry.ReasoningEfforts, effort) {
			return errors.New("所选模型不支持此推理强度")
		}
	}
	return nil
}

func parseOptions(options map[string]json.RawMessage) (effort string, err error) {
	for key, value := range options {
		if key != reasoningEffort {
			return "", fmt.Errorf("不支持的 Codex 选项：%s", key)
		}
		if json.Unmarshal(value, &effort) != nil || effort == "" || effort != strings.TrimSpace(effort) {
			return "", errors.New("reasoningEffort 必须是首尾无空白的非空字符串")
		}
	}
	return effort, nil
}

func (d *Driver) RouterRegistrationChoices() engine.RegistrationChoices {
	return d.RegistrationChoices()
}

func (d *Driver) ValidateRouterRegistration(model string, options map[string]json.RawMessage) error {
	return d.ValidateRegistration(model, options)
}
