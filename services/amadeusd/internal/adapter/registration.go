package adapter

import (
	"context"
	"maps"
	"slices"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

type registrationDiscovery interface {
	DiscoverRegistration(context.Context) error
}

type workerRegistration interface {
	RegistrationChoices() RegistrationChoices
	ValidateRegistration(model string, options p.EngineOptions) error
}

type routerRegistration interface {
	RouterRegistrationChoices() RegistrationChoices
	ValidateRouterRegistration(model string, options p.EngineOptions) error
}

type RegistrationChoices struct {
	Profiles                []string           `json:"profiles,omitempty"`
	DefaultProfile          string             `json:"defaultProfile,omitempty"`
	DefaultModel            string             `json:"defaultModel,omitempty"`
	DefaultModelsByProfile  map[string]string  `json:"defaultModelsByProfile,omitempty"`
	Models                  []Model            `json:"models,omitempty"`
	ModelsByProfile         map[string][]Model `json:"modelsByProfile,omitempty"`
	SupportsReasoningEffort bool               `json:"supportsReasoningEffort,omitempty"`
}

type Model struct {
	ID               string   `json:"id"`
	ReasoningEfforts []string `json:"reasoningEfforts"`
}

type RegistrationRole uint8

const (
	WorkerRegistration RegistrationRole = iota
	RouterRegistrationRole
)

type RegistrationOption struct {
	ID        string `json:"id"`
	Available bool   `json:"available"`
	Reason    string `json:"reason"`
	RegistrationChoices
}

func (a *Adapter) RegistrationOptions(role RegistrationRole) []RegistrationOption {
	options := make([]RegistrationOption, 0, len(a.ids))
	for _, id := range a.ids {
		driver := a.drivers[id]
		choices, _ := registrationFor(driver.Driver, role)
		if choices != nil {
			options = append(options, RegistrationOption{
				ID:                  id,
				Available:           driver.status.Available,
				Reason:              registrationUnavailableReason(driver.status),
				RegistrationChoices: cloneRegistrationChoices(choices()),
			})
		}
	}
	return options
}

func (a *Adapter) ValidateRegistration(id string, role RegistrationRole, model string, options p.EngineOptions) error {
	driver := a.drivers[id]
	_, validate := registrationFor(driver.Driver, role)
	if validate == nil {
		return ErrUnsupported
	}
	if reason := registrationUnavailableReason(driver.status); reason != "" {
		return unavailableRegistration(reason)
	}
	return validate(model, options)
}

func registrationFor(driver Driver, role RegistrationRole) (func() RegistrationChoices, func(string, p.EngineOptions) error) {
	switch role {
	case WorkerRegistration:
		if registration, ok := driver.(workerRegistration); ok {
			return registration.RegistrationChoices, registration.ValidateRegistration
		}
	case RouterRegistrationRole:
		if registration, ok := driver.(routerRegistration); ok {
			return registration.RouterRegistrationChoices, registration.ValidateRouterRegistration
		}
	}
	return nil, nil
}

func registrationUnavailableReason(status p.EngineRegistration) string {
	if status.Available {
		return ""
	}
	if status.Diagnostic != "" {
		return status.Diagnostic
	}
	return "引擎当前不可用"
}

type unavailableRegistration string

func (err unavailableRegistration) Error() string { return string(err) }
func (err unavailableRegistration) Unwrap() error { return ErrUnavailable }

func cloneRegistrationChoices(choices RegistrationChoices) RegistrationChoices {
	choices.Profiles = slices.Clone(choices.Profiles)
	choices.DefaultModelsByProfile = maps.Clone(choices.DefaultModelsByProfile)
	choices.Models = cloneModels(choices.Models)
	choices.ModelsByProfile = maps.Clone(choices.ModelsByProfile)
	for profile, models := range choices.ModelsByProfile {
		choices.ModelsByProfile[profile] = cloneModels(models)
	}
	return choices
}

func cloneModels(models []Model) []Model {
	models = slices.Clone(models)
	for i := range models {
		models[i].ReasoningEfforts = slices.Clone(models[i].ReasoningEfforts)
	}
	return models
}
