package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"slices"
	"time"

	"github.com/Cosss7/amadeus/packages/startup"
)

type launcherMessage struct {
	Type   string          `json:"type"`
	Config *startup.Config `json:"config,omitempty"`
	Roots  []string        `json:"roots,omitempty"`
}

func receiveStartup(reader *json.Decoder) (startup.Config, error) {
	var first launcherMessage
	if err := reader.Decode(&first); err != nil {
		return startup.Config{}, fmt.Errorf("read launcher startup configuration: %w", err)
	}
	if first.Type != "start" || first.Config == nil || first.Roots != nil {
		return startup.Config{}, errors.New("launcher startup requires a start message with local configuration")
	}
	return *first.Config, nil
}

func receiveControl(ctx context.Context, reader *json.Decoder, roots chan<- []string) error {
	for {
		var message launcherMessage
		if err := reader.Decode(&message); err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return fmt.Errorf("read runtime command: %w", err)
		}
		switch {
		case message.Type == "stop" && message.Config == nil && message.Roots == nil:
			return nil
		case message.Type == "authorize" && message.Config == nil && len(message.Roots) > 0:
			select {
			case roots <- message.Roots:
			case <-ctx.Done():
				return ctx.Err()
			}
		default:
			return errors.New("unexpected launcher runtime command")
		}
	}
}

func watchAuthorization(ctx context.Context, options startup.Options, initial []string, roots chan<- []string) {
	options.AuthorizationOnly = true
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	seen := initial
	var lastError string
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		loaded, err := startup.Load(options)
		if err != nil {
			if err.Error() != lastError {
				lastError = err.Error()
				log.Printf("Read updated authorization: %v", err)
			}
			continue
		}
		lastError = ""
		next := loaded.Execution.Roots
		if slices.Equal(seen, next) {
			continue
		}
		select {
		case roots <- next:
			seen = next
		case <-ctx.Done():
			return
		}
	}
}
