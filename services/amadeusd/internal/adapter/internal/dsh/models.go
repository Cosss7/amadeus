package dsh

import (
	"errors"
	"slices"

	p "github.com/Cosss7/amadeus/packages/protocol"
	backend "github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/driver"
)

func (d *Driver) RegistrationChoices() backend.RegistrationChoices {
	choices := backend.RegistrationChoices{
		Profiles: d.Options.Profiles(), DefaultProfile: d.Options.Profile,
		DefaultModel:            d.catalogFor(d.Options.Profile, false).DefaultModel,
		SupportsReasoningEffort: true,
		ModelsByProfile:         make(map[string][]backend.Model),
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

func (d *Driver) RouterRegistrationChoices() backend.RegistrationChoices {
	return backend.RegistrationChoices{
		DefaultModel:            d.routerCatalog.DefaultModel,
		Models:                  d.routerCatalog.Models,
		SupportsReasoningEffort: true,
	}
}

func (d *Driver) ValidateRegistration(model string, options p.DriverOptions) error {
	if err := options.Validate(); err != nil {
		return err
	}
	o := d.Options
	profile := o.Profile
	if name := string(options.Profile); name != "" {
		if !slices.Contains(o.Profiles(), name) {
			return errors.New("请选择可用的 dsh SDK profile")
		}
		profile = name
	}
	return d.catalogFor(profile, false).validateReasoningEffort(model, string(options.ReasoningEffort))
}

func (d *Driver) ValidateRouterRegistration(model string, options p.DriverOptions) error {
	if options.Profile != "" {
		return errors.New("不支持的 Christina dsh 选项：profile")
	}
	if err := options.Validate(); err != nil {
		return err
	}
	return d.routerCatalog.validateReasoningEffort(model, string(options.ReasoningEffort))
}

func (catalog modelCatalog) validateReasoningEffort(model, effort string) error {
	if effort == "" {
		return nil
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
