package dsh

import (
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"strings"
)

const ReasoningEffortOption = "reasoningEffort"

type Model struct {
	ID               string   `json:"id"`
	ReasoningEfforts []string `json:"reasoningEfforts"`
}

// Catalog supplies registration choices for the selected SDK profile. The SDK
// stdio protocol has no discovery method and resolves the actual model at initialize.
func (o Options) Catalog(profile string) []Model {
	if profile == "" {
		profile = o.Profile
	}
	if models, configured := o.Models[profile]; configured {
		catalog := make([]Model, 0, len(models))
		for _, id := range slices.Sorted(maps.Keys(models)) {
			catalog = append(catalog, Model{ID: id, ReasoningEfforts: append([]string{}, models[id]...)})
		}
		return catalog
	}
	if o.Provider == "deepseek-official" && (profile == "sdk" || profile == "sdk-minimal") {
		return []Model{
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

func (o Options) ValidateRegistration(model string, options map[string]json.RawMessage) error {
	profile := o.Profile
	if raw, selected := options[ProfileOption]; selected {
		name, err := ParseProfile(raw)
		if err != nil || !slices.Contains(o.Profiles(), name) {
			return errors.New("请选择可用的 dsh SDK profile")
		}
		profile = name
	}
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
	for _, entry := range o.Catalog(profile) {
		if entry.ID == model && !slices.Contains(entry.ReasoningEfforts, effort) {
			return errors.New("所选模型不支持此推理强度")
		}
	}
	return nil
}
