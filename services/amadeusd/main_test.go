package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/packages/startup"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/dsh"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine/fake"
)

func TestStandaloneAuthorizationReloadAppliesRootsAlongsideStartupChanges(t *testing.T) {
	t.Setenv("AMADEUS_WORK_DIR", "")
	t.Setenv("AMADEUS_NODE_NAME", "")
	directory := t.TempDir()
	settings := filepath.Join(directory, "config.yaml")
	write := func(root, name string) {
		t.Helper()
		data := fmt.Sprintf("node:\n  name: %q\n  roots: [%q]\n", name, filepath.ToSlash(root))
		if err := os.WriteFile(settings, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(directory, "current node")
	options := startup.Options{File: settings}
	initial, err := startup.Load(options)
	if err != nil {
		t.Fatal(err)
	}
	narrowed := filepath.Join(directory, "authorized")
	if err := os.Mkdir(narrowed, 0700); err != nil {
		t.Fatal(err)
	}
	write(narrowed, "name requiring a restart")
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	updates := make(chan []string, 1)
	go watchAuthorization(ctx, options, initial.Node, func(roots []string, _ []p.ProjectAuthorization) error {
		updates <- roots
		return nil
	})
	select {
	case roots := <-updates:
		if len(roots) != 1 || filepath.Clean(roots[0]) != narrowed {
			t.Fatalf("got authorization roots %v, want only %q", roots, narrowed)
		}
	case <-ctx.Done():
		t.Fatal("startup field change blocked authorization reload")
	}
}

func TestEngineRegistrationReportsProbeAvailability(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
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
