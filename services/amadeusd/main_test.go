package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Cosss7/amadeus/packages/startup"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/dsh"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/fake"
)

func TestLocalStartupRejectsUnknownEngine(t *testing.T) {
	config := startup.Config{Engines: startup.EngineConfigs{"unknown": json.RawMessage(`{}`)}}
	if err := resolveLocalEngines(&config); err == nil || !strings.Contains(err.Error(), "engines.unknown") {
		t.Fatalf("resolve engine configuration: %v", err)
	}
	if _, _, err := localEngines(t.Context(), config.Engines); err == nil || !strings.Contains(err.Error(), "engines.unknown") {
		t.Fatalf("assemble managed engine configuration: %v", err)
	}
}

func TestEngineRegistrationReportsProbeAvailability(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	scriptDir := t.TempDir()
	script := filepath.Join(scriptDir, "dsh entry.js")
	if err := os.WriteFile(script, nil, 0600); err != nil {
		t.Fatal(err)
	}
	scriptDriver := func(path string) engine.Driver {
		return &dsh.Driver{Options: dsh.Options{Command: []string{executable, path}, EntryScript: path}}
	}
	cases := []struct {
		name       string
		driver     engine.Driver
		available  bool
		diagnostic string
	}{
		{name: "offline fake", driver: fake.NewScripted(), available: true},
		{name: "dsh not configured", driver: &dsh.Driver{}, diagnostic: "not configured"},
		{name: "dsh program missing", driver: &dsh.Driver{Options: dsh.Options{Command: []string{filepath.Join(t.TempDir(), "missing-dsh.exe")}}}, diagnostic: ""},
		{name: "dsh launch program found", driver: &dsh.Driver{Options: dsh.Options{Command: []string{executable}}}, available: true, diagnostic: "authentication and model access are verified during execution"},
		{name: "dsh script missing", driver: scriptDriver(filepath.Join(scriptDir, "missing.js")), diagnostic: "dsh entry script"},
		{name: "dsh script is a directory", driver: scriptDriver(scriptDir), diagnostic: "is not a regular file"},
		{name: "dsh script found", driver: scriptDriver(script), available: true},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			registration := probeEngine(context.Background(), test.driver)
			if registration.ID != test.driver.Definition().ID || registration.Available != test.available || !strings.Contains(registration.Diagnostic, test.diagnostic) {
				t.Fatal(registration)
			}
			if !registration.Available && registration.Diagnostic == "" {
				t.Fatal("unavailable engine lost the probe failure reason")
			}
			if err := registration.Capabilities.Validate(); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestEngineRegistrationRetainsProbeError(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	registration := probeEngine(ctx, fake.New())
	if registration.Available || registration.Diagnostic != context.Canceled.Error() || registration.Capabilities != fake.New().Definition().Capabilities {
		t.Fatal("probe failure was reported as available or lost its reason", registration)
	}
}
