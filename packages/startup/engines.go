package startup

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"

	"gopkg.in/yaml.v3"
)

// EngineSource records the bases for resolving file and process overrides.
type EngineSource struct {
	WorkingDir       string
	FileDir          string
	NodeExecutable   string
	DisableDiscovery bool
}

// EngineConfigs carries raw adapter settings keyed by engine ID.
type EngineConfigs map[string]json.RawMessage

func (c *EngineConfigs) UnmarshalYAML(node *yaml.Node) error {
	if node.Kind != yaml.MappingNode {
		return &yaml.TypeError{Errors: []string{fmt.Sprintf("line %d: engines requires a mapping", node.Line)}}
	}
	var values map[string]any
	if err := node.Decode(&values); err != nil {
		return err
	}
	configs := make(EngineConfigs, len(values))
	for id, value := range values {
		raw, err := json.Marshal(value)
		if err != nil {
			return &yaml.TypeError{Errors: []string{fmt.Sprintf("line %d: engine settings require JSON-compatible values", node.Line)}}
		}
		configs[id] = raw
	}
	*c = configs
	return nil
}

// DecodeEngine applies a configured object to an adapter's defaults.
func DecodeEngine(raw json.RawMessage, target any) error {
	if raw == nil {
		return nil
	}
	if raw = bytes.TrimSpace(raw); len(raw) == 0 || raw[0] != '{' {
		return errors.New("engine configuration requires an object")
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		if strings.HasPrefix(err.Error(), "json: unknown field ") {
			return errors.New("unknown configuration field")
		}
		return errors.New("engine configuration value has the wrong type or invalid syntax")
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return errors.New("expected one engine configuration object")
	}
	return nil
}
