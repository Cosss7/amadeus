package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"path/filepath"
	"slices"
	"time"

	"github.com/Cosss7/amadeus/packages/startup"
)

type authorizationSource struct {
	Directory string `json:"directory"`
	File      string `json:"file,omitempty"`
	WorkDir   string `json:"workDir,omitempty"`
}

type launcherMessage struct {
	Type          string               `json:"type"`
	Config        *startup.Config      `json:"config,omitempty"`
	Authorization *authorizationSource `json:"authorization,omitempty"`
}

func receiveStartup(reader *json.Decoder) (launcherMessage, error) {
	var first launcherMessage
	if err := reader.Decode(&first); err != nil {
		return launcherMessage{}, fmt.Errorf("read launcher startup configuration: %w", err)
	}
	if first.Type != "start" || first.Config == nil {
		return launcherMessage{}, errors.New("launcher startup requires a start message with local configuration")
	}
	if first.Authorization != nil && !filepath.IsAbs(first.Authorization.Directory) {
		return launcherMessage{}, errors.New("launcher authorization requires an absolute invocation directory")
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
	if message.Type != "stop" || message.Config != nil || message.Authorization != nil {
		return errors.New("unexpected launcher runtime command")
	}
	return nil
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
