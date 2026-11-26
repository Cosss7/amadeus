package dsh

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"

	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
)

const ReasoningEffortOption = "reasoningEffort"

func (d *Driver) RegistrationChoices() engine.RegistrationChoices {
	choices := engine.RegistrationChoices{
		Profiles: d.Options.Profiles(), DefaultProfile: d.Options.Profile, DefaultModel: d.Options.Model,
		SupportsReasoningEffort: true,
		ModelsByProfile:         make(map[string][]engine.Model),
	}
	for _, profile := range choices.Profiles {
		if models := d.Options.catalog(profile); len(models) != 0 {
			choices.ModelsByProfile[profile] = models
		}
	}
	return choices
}

func (d *Driver) RouterRegistrationChoices() engine.RegistrationChoices {
	return engine.RegistrationChoices{
		DefaultModel:            d.Options.Model,
		Models:                  d.Options.catalog(routerProfileName),
		SupportsReasoningEffort: true,
	}
}

// catalog supplies registration choices for the selected SDK profile. The SDK
// stdio protocol has no discovery method and resolves the actual model at initialize.
func (o Options) catalog(profile string) []engine.Model {
	if profile == "" {
		profile = o.Profile
	}
	if models, configured := o.Models[profile]; configured {
		catalog := make([]engine.Model, 0, len(models))
		for _, id := range slices.Sorted(maps.Keys(models)) {
			catalog = append(catalog, engine.Model{ID: id, ReasoningEfforts: append([]string{}, models[id]...)})
		}
		return catalog
	}
	if o.Provider == "deepseek-official" && (profile == "sdk" || profile == "sdk-minimal" || profile == routerProfileName) {
		return []engine.Model{
			{ID: "deepseek-flash", ReasoningEfforts: []string{"off", "low", "high", "max"}},
			{ID: "deepseek-v4-pro", ReasoningEfforts: []string{"off", "low", "high", "max"}},
		}
	}
	return nil
}

func ParseReasoningEffort(raw json.RawMessage) (string, error) {
	var effort string
	if json.Unmarshal(raw, &effort) != nil || effort == "" || effort != strings.TrimSpace(effort) {
		return "", errors.New("reasoningEffort 必须是首尾无空白的非空字符串")
	}
	return effort, nil
}

func (d *Driver) ValidateRegistration(model string, options map[string]json.RawMessage) error {
	for key := range options {
		if key != ProfileOption && key != ReasoningEffortOption {
			return fmt.Errorf("不支持的 dsh 选项：%s", key)
		}
	}
	o := d.Options
	profile := o.Profile
	if raw, selected := options[ProfileOption]; selected {
		name, err := ParseProfile(raw)
		if err != nil || !slices.Contains(o.Profiles(), name) {
			return errors.New("请选择可用的 dsh SDK profile")
		}
		profile = name
	}
	return o.validateReasoningEffort(profile, model, options)
}

func (d *Driver) ValidateRouterRegistration(model string, options map[string]json.RawMessage) error {
	for key := range options {
		if key != ReasoningEffortOption {
			return fmt.Errorf("不支持的 Christina dsh 选项：%s", key)
		}
	}
	return d.Options.validateReasoningEffort(routerProfileName, model, options)
}

func (o Options) validateReasoningEffort(profile, model string, options map[string]json.RawMessage) error {
	raw, selected := options[ReasoningEffortOption]
	if !selected {
		return nil
	}
	effort, err := ParseReasoningEffort(raw)
	if err != nil {
		return err
	}
	if model == "" {
		model = o.Model
	}
	for _, entry := range o.catalog(profile) {
		if entry.ID == model && !slices.Contains(entry.ReasoningEfforts, effort) {
			return errors.New("所选模型不支持此推理强度")
		}
	}
	return nil
}
