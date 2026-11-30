package adapter_test

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter"
	backend "github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/driver"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/dsh"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/fake"
)

type startupProbeDriver struct {
	backend.Driver
	backend.Resumer
}

func startupStatus(t *testing.T, ctx context.Context, driver backend.Driver) p.EngineRegistration {
	t.Helper()
	// Exercise the startup probe without running the driver's model discovery.
	resumer, _ := driver.(backend.Resumer)
	adapter, err := adapter.NewWithDrivers(ctx, startupProbeDriver{driver, resumer})
	if err != nil {
		t.Fatal(err)
	}
	status, ok := adapter.Status(driver.Definition().ID)
	if !ok {
		t.Fatal("startup probe produced no status")
	}
	return status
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
	scriptDriver := func(path string) backend.Driver {
		return &dsh.Driver{Options: dsh.Options{Command: []string{executable, path}, EntryScript: path}}
	}
	cases := []struct {
		name       string
		driver     backend.Driver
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
			registration := startupStatus(t, t.Context(), test.driver)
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
	registration := startupStatus(t, ctx, fake.New())
	if registration.Available || registration.Diagnostic != context.Canceled.Error() || registration.Capabilities != fake.New().Definition().Capabilities {
		t.Fatal("probe failure was reported as available or lost its reason", registration)
	}
}
