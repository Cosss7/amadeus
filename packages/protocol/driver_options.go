package protocol

import (
	"encoding/json"
	"errors"
	"strings"
)

type DriverOptions struct {
	Profile         OptionText `json:"profile,omitempty"`
	ReasoningEffort OptionText `json:"reasoningEffort,omitempty"`
}

// OptionText requires a non-empty string when an optional setting is supplied.
type OptionText string

func (value *OptionText) UnmarshalJSON(data []byte) error {
	var text string
	if err := json.Unmarshal(data, &text); err != nil || text == "" || text != strings.TrimSpace(text) {
		return errors.New("驱动选项必须是首尾无空白的非空字符串")
	}
	*value = OptionText(text)
	return nil
}

func (options DriverOptions) Validate() error {
	if profile := string(options.Profile); profile != strings.TrimSpace(profile) {
		return errors.New("profile 必须是首尾无空白的非空字符串")
	}
	if effort := string(options.ReasoningEffort); effort != strings.TrimSpace(effort) {
		return errors.New("reasoningEffort 必须是首尾无空白的非空字符串")
	}
	return nil
}
