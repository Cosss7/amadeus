package driver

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
