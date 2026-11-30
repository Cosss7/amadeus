package dsh

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
)

const ReasoningEffortOption = "reasoningEffort"

func (d *Driver) RegistrationChoices() engine.RegistrationChoices {
	choices := engine.RegistrationChoices{
		Profiles: d.Options.Profiles(), DefaultProfile: d.Options.Profile,
		DefaultModel:            d.catalogFor(d.Options.Profile, false).DefaultModel,
		SupportsReasoningEffort: true,
		ModelsByProfile:         make(map[string][]engine.Model),
		DefaultModelsByProfile:  make(map[string]string),
	}
	for _, profile := range choices.Profiles {
		catalog := d.catalogFor(profile, false)
		if len(catalog.Models) != 0 {
			choices.ModelsByProfile[profile] = catalog.Models
		}
		if catalog.DefaultModel != "" {
			choices.DefaultModelsByProfile[profile] = catalog.DefaultModel
		}
	}
	return choices
}

func (d *Driver) RouterRegistrationChoices() engine.RegistrationChoices {
	return engine.RegistrationChoices{
		DefaultModel:            d.routerCatalog.DefaultModel,
		Models:                  d.routerCatalog.Models,
		SupportsReasoningEffort: true,
	}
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
	return d.catalogFor(profile, false).validateReasoningEffort(model, options)
}

func (d *Driver) ValidateRouterRegistration(model string, options map[string]json.RawMessage) error {
	for key := range options {
		if key != ReasoningEffortOption {
			return fmt.Errorf("不支持的 Christina dsh 选项：%s", key)
		}
	}
	return d.routerCatalog.validateReasoningEffort(model, options)
}

func (catalog modelCatalog) validateReasoningEffort(model string, options map[string]json.RawMessage) error {
	raw, selected := options[ReasoningEffortOption]
	if !selected {
		return nil
	}
	effort, err := ParseReasoningEffort(raw)
	if err != nil {
		return err
	}
	if model == "" {
		model = catalog.DefaultModel
	}
	for _, entry := range catalog.Models {
		if entry.ID == model && !slices.Contains(entry.ReasoningEfforts, effort) {
			return errors.New("所选模型不支持此推理强度")
		}
	}
	return nil
}
