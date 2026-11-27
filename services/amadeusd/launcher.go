package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"

	"github.com/Cosss7/amadeus/packages/startup"
)

type launcherMessage struct {
	Type   string          `json:"type"`
	Config *startup.Config `json:"config,omitempty"`
}

func receiveStartup(reader *json.Decoder) (launcherMessage, error) {
	var first launcherMessage
	if err := reader.Decode(&first); err != nil {
		return launcherMessage{}, fmt.Errorf("read launcher startup configuration: %w", err)
	}
	if first.Type != "start" || first.Config == nil {
		return launcherMessage{}, errors.New("launcher startup requires a start message with local configuration")
	}
	if err := first.Config.Validate(); err != nil {
		return launcherMessage{}, err
	}
	return first, nil
}

func receiveControl(reader *json.Decoder) error {
	var message launcherMessage
	if err := reader.Decode(&message); err != nil {
		if errors.Is(err, io.EOF) {
			return nil
		}
		return fmt.Errorf("read runtime command: %w", err)
	}
	if message.Type != "stop" || message.Config != nil {
		return errors.New("unexpected launcher runtime command")
	}
	return nil
}
