package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"reflect"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/packages/startup"
)

type launcherMessage struct {
	Type     string            `json:"type"`
	Node     *startup.Node     `json:"node,omitempty"`
	Roots    []string          `json:"roots,omitempty"`
	Projects []startup.Project `json:"projects,omitempty"`
}

func receiveStartup(reader *json.Decoder) (startup.Node, error) {
	var first launcherMessage
	if err := reader.Decode(&first); err != nil {
		return startup.Node{}, fmt.Errorf("read launcher startup configuration: %w", err)
	}
	if first.Type != "start" || first.Node == nil || first.Roots != nil || first.Projects != nil {
		return startup.Node{}, errors.New("launcher startup requires a start message with node configuration")
	}
	return *first.Node, nil
}

func receiveControl(reader *json.Decoder, update func([]string, []p.ProjectAuthorization) error) error {
	for {
		var message launcherMessage
		if err := reader.Decode(&message); err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return fmt.Errorf("read runtime command: %w", err)
		}
		switch {
		case message.Type == "stop" && message.Node == nil && message.Roots == nil && message.Projects == nil:
			return nil
		case message.Type == "authorize" && message.Node == nil:
			if err := update(message.Roots, projectAuthorizations(message.Projects)); err != nil {
				log.Printf("Update local authorization: %v", err)
			}
		default:
			return errors.New("unexpected launcher runtime command")
		}
	}
}

func projectAuthorizations(projects []startup.Project) []p.ProjectAuthorization {
	authorizations := make([]p.ProjectAuthorization, len(projects))
	for i, project := range projects {
		authorizations[i] = p.ProjectAuthorization{ID: project.ID, Repository: project.Repository}
	}
	return authorizations
}

func watchAuthorization(ctx context.Context, options startup.Options, initial startup.Node, update func([]string, []p.ProjectAuthorization) error) {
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
		next := loaded.Node
		if reflect.DeepEqual(seen, next) {
			continue
		}
		seen = next
		startupFields := next
		startupFields.Roots, startupFields.Projects = initial.Roots, initial.Projects
		if !reflect.DeepEqual(initial, startupFields) {
			log.Print("Node startup configuration changes require a restart")
		}
		if ctx.Err() != nil {
			return
		}
		if err := update(next.Roots, projectAuthorizations(next.Projects)); err != nil {
			log.Printf("Update local authorization: %v", err)
		}
	}
}
