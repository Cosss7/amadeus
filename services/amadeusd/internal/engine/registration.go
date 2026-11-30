package engine

import (
	"context"
	"maps"
	"slices"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

// RegistrationDiscovery is an optional startup lookup for native registration choices.
type RegistrationDiscovery interface {
	DiscoverRegistration(context.Context) error
}

// Registration describes configuration that can be selected before a driver is available.
type Registration interface {
	Definition() Definition
	RegistrationChoices() RegistrationChoices
	ValidateRegistration(model string, options p.EngineOptions) error
}

// RouterRegistration describes the configuration supported for Router execution.
type RouterRegistration interface {
	Definition() Definition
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

func (r *Registry) Registration(id string) (Registration, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	registration, ok := r.drivers[id].(Registration)
	return registration, ok
}

func (r *Registry) Registrations() []Registration {
	r.mu.RLock()
	defer r.mu.RUnlock()
	registrations := make([]Registration, 0, len(r.drivers))
	for _, id := range slices.Sorted(maps.Keys(r.drivers)) {
		if registration, ok := r.drivers[id].(Registration); ok {
			registrations = append(registrations, registration)
		}
	}
	return registrations
}

func (r *Registry) RouterRegistration(id string) (RouterRegistration, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	registration, ok := r.drivers[id].(RouterRegistration)
	return registration, ok
}

func (r *Registry) RouterRegistrations() []RouterRegistration {
	r.mu.RLock()
	defer r.mu.RUnlock()
	registrations := make([]RouterRegistration, 0, len(r.drivers))
	for _, id := range slices.Sorted(maps.Keys(r.drivers)) {
		if registration, ok := r.drivers[id].(RouterRegistration); ok {
			registrations = append(registrations, registration)
		}
	}
	return registrations
}
