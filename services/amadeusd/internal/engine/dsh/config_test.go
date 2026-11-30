package dsh

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/packages/startup"
)

func isolateLaunchEnvironment(t *testing.T) {
	t.Helper()
	for _, name := range []string{"AMADEUS_DSH_BIN", "AMADEUS_DSH_PROFILE", "AMADEUS_DSH_PROVIDER", "AMADEUS_DSH_HOME", "DSH_HOME"} {
		t.Setenv(name, "")
	}
}

func readOptions(t *testing.T, raw json.RawMessage, source startup.EngineSource) Options {
	t.Helper()
	driver, err := New(raw, source)
	if err != nil {
		t.Fatal(err)
	}
	return driver.(*Driver).Options
}

func TestResolveOptionsHonorsFileAndEnvironmentSources(t *testing.T) {
	isolateLaunchEnvironment(t)
	source := startup.EngineSource{WorkingDir: t.TempDir(), FileDir: t.TempDir()}
	raw := json.RawMessage(`{"command":["./tools/direct dsh","--flag","relative argument"],"profile":"file-profile","provider":"file-provider","home":"stored home"}`)
	options := readOptions(t, raw, source)
	wantCommand := []string{filepath.Join(source.FileDir, "tools", "direct dsh"), "--flag", "relative argument"}
	if !reflect.DeepEqual(options.Command, wantCommand) || options.EntryScript != "" || options.Home != filepath.Join(source.FileDir, "stored home") ||
		options.Profile != "file-profile" || options.Provider != "file-provider" {
		t.Fatalf("file options: %+v", options)
	}

	t.Setenv("AMADEUS_DSH_PROFILE", "env-profile")
	t.Setenv("AMADEUS_DSH_BIN", "actual entry.js")
	t.Setenv("DSH_HOME", "dsh home")
	options = readOptions(t, raw, source)
	entry := filepath.Join(source.WorkingDir, "actual entry.js")
	node, err := exec.LookPath("node")
	if err != nil {
		node = "node"
	}
	wantCommand = []string{node, entry}
	if !reflect.DeepEqual(options.Command, wantCommand) || options.EntryScript != entry || options.Home != filepath.Join(source.WorkingDir, "dsh home") ||
		options.Profile != "env-profile" || options.Provider != "file-provider" {
		t.Fatalf("environment options: %+v", options)
	}

	t.Setenv("AMADEUS_DSH_HOME", "amadeus dsh home")
	t.Setenv("AMADEUS_DSH_PROFILE", "")
	options = readOptions(t, raw, source)
	if options.Home != filepath.Join(source.WorkingDir, "amadeus dsh home") || options.Profile != "file-profile" {
		t.Fatalf("overridden home or restored profile: %+v", options)
	}
}

func TestNewResolvesNodeScriptRelativeToConfiguration(t *testing.T) {
	isolateLaunchEnvironment(t)
	source := startup.EngineSource{WorkingDir: t.TempDir(), FileDir: t.TempDir()}
	raw := json.RawMessage(`{"command":["node","./tools/dsh entry.js","relative argument"]}`)
	options := readOptions(t, raw, source)
	entry := filepath.Join(source.FileDir, "tools", "dsh entry.js")
	if options.EntryScript != entry || !reflect.DeepEqual(options.Command, []string{"node", entry, "relative argument"}) {
		t.Fatalf("command %q with entry %q", options.Command, options.EntryScript)
	}
}

func TestNewPrefersFirstNativeEntryUnlessExplicitlyConfigured(t *testing.T) {
	isolateLaunchEnvironment(t)
	name := "dsh"
	if os.PathSeparator == '\\' {
		name = "dsh.exe"
	}
	wrappers, first, second := t.TempDir(), t.TempDir(), t.TempDir()
	for _, candidate := range []string{filepath.Join(wrappers, "dsh.exe.cmd"), filepath.Join(first, name), filepath.Join(second, name)} {
		if err := os.WriteFile(candidate, nil, 0700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", strings.Join([]string{wrappers, first, second}, string(os.PathListSeparator)))
	source := startup.EngineSource{FileDir: second}
	if got := readOptions(t, nil, source).Command; !reflect.DeepEqual(got, []string{filepath.Join(first, name)}) {
		t.Fatalf("discovered command: %q", got)
	}
	raw, err := json.Marshal(map[string][]string{"command": {filepath.Join(second, name)}})
	if err != nil {
		t.Fatal(err)
	}
	if got := readOptions(t, raw, source).Command; !reflect.DeepEqual(got, []string{filepath.Join(second, name)}) {
		t.Fatalf("explicit command: %q", got)
	}
	source.DisableDiscovery = true
	if got := readOptions(t, nil, source).Command; len(got) != 0 {
		t.Fatalf("offline command: %q", got)
	}
}

func TestNewRejectsMalformedDeploymentSettings(t *testing.T) {
	isolateLaunchEnvironment(t)
	for _, test := range []struct{ raw, want string }{
		{`{"command":[""]}`, "command requires a launch program"},
		{`{"entryScript":"secret"}`, "entryScript is derived"},
		{`{"profile":"sdk-minimal"}`, "no longer offered"},
		{`{"model":"old-default"}`, "unknown configuration field"},
		{`{"models":{"sdk":{"model":["high"]}}}`, "unknown configuration field"},
		{`{"secret":true}`, "unknown configuration field"},
	} {
		_, err := New(json.RawMessage(test.raw), startup.EngineSource{})
		if err == nil || !strings.Contains(err.Error(), test.want) || strings.Contains(err.Error(), "secret") {
			t.Fatalf("expected a safe %q error, got %v", test.want, err)
		}
	}
}

func TestRetiredProfileRemainsValidForExistingDispatch(t *testing.T) {
	isolateLaunchEnvironment(t)
	source := startup.EngineSource{DisableDiscovery: true}
	engineDriver, err := New(nil, source)
	if err != nil {
		t.Fatal(err)
	}
	driver := engineDriver.(*Driver)
	if driver.Options.Profile != "sdk" {
		t.Fatalf("unexpected default profile %q", driver.Options.Profile)
	}
	options := map[string]json.RawMessage{ProfileOption: json.RawMessage(`"sdk-minimal"`)}
	if err := driver.ValidateRegistration("", options); err == nil {
		t.Fatal("accepted sdk-minimal as a new Worker profile")
	}
	if profile, err := driver.validateConfig(p.SessionConfig{Options: options}); err != nil || profile != "sdk-minimal" {
		t.Fatalf("existing dispatch profile = %q, %v", profile, err)
	}
	t.Setenv("AMADEUS_DSH_PROFILE", "sdk-minimal")
	if _, err := New(nil, source); err == nil || !strings.Contains(err.Error(), "no longer offered") {
		t.Fatalf("retired deployment default was not rejected: %v", err)
	}
}
