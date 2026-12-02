package dsh

import (
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
	backend "github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/driver"
)

func isolateLaunchEnvironment(t *testing.T) {
	t.Helper()
	for _, name := range []string{"AMADEUS_DSH_BIN", "AMADEUS_DSH_PROFILE", "AMADEUS_DSH_PROVIDER", "AMADEUS_DSH_HOME", "DSH_HOME"} {
		t.Setenv(name, "")
	}
}

func readOptions(t *testing.T, config Config, source backend.LaunchContext) Options {
	t.Helper()
	driver, err := New(config, source)
	if err != nil {
		t.Fatal(err)
	}
	return driver.(*Driver).Options
}

func TestResolveOptionsHonorsFileAndEnvironmentSources(t *testing.T) {
	isolateLaunchEnvironment(t)
	source := backend.LaunchContext{WorkingDir: t.TempDir(), FileDir: t.TempDir()}
	config := Config{
		Command: []string{"./tools/direct dsh", "--flag", "relative argument"},
		Profile: new("file-profile"), Provider: "file-provider", Home: new("stored home"),
	}
	options := readOptions(t, config, source)
	wantCommand := []string{filepath.Join(source.FileDir, "tools", "direct dsh"), "--flag", "relative argument"}
	if !reflect.DeepEqual(options.Command, wantCommand) || options.EntryScript != "" || options.Home != filepath.Join(source.FileDir, "stored home") ||
		options.Profile != "file-profile" || options.Provider != "file-provider" {
		t.Fatalf("file options: %+v", options)
	}

	t.Setenv("AMADEUS_DSH_PROFILE", "env-profile")
	t.Setenv("AMADEUS_DSH_BIN", "actual entry.js")
	t.Setenv("DSH_HOME", "dsh home")
	options = readOptions(t, config, source)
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
	options = readOptions(t, config, source)
	if options.Home != filepath.Join(source.WorkingDir, "amadeus dsh home") || options.Profile != "file-profile" {
		t.Fatalf("overridden home or restored profile: %+v", options)
	}
}

func TestNewResolvesNodeScriptRelativeToConfiguration(t *testing.T) {
	isolateLaunchEnvironment(t)
	source := backend.LaunchContext{WorkingDir: t.TempDir(), FileDir: t.TempDir()}
	options := readOptions(t, Config{Command: []string{"node", "./tools/dsh entry.js", "relative argument"}}, source)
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
	source := backend.LaunchContext{FileDir: second}
	if got := readOptions(t, Config{}, source).Command; !reflect.DeepEqual(got, []string{filepath.Join(first, name)}) {
		t.Fatalf("discovered command: %q", got)
	}
	config := Config{Command: []string{filepath.Join(second, name)}}
	if got := readOptions(t, config, source).Command; !reflect.DeepEqual(got, []string(config.Command)) {
		t.Fatalf("explicit command: %q", got)
	}
	source.DisableDiscovery = true
	if got := readOptions(t, Config{}, source).Command; len(got) != 0 {
		t.Fatalf("offline command: %q", got)
	}
}

func TestNewRejectsInvalidDeploymentSettings(t *testing.T) {
	isolateLaunchEnvironment(t)
	for _, test := range []struct {
		config Config
		want   string
	}{
		{Config{Command: []string{""}}, "command requires a launch program"},
		{Config{Profile: new("sdk-minimal")}, "no longer offered"},
	} {
		_, err := New(test.config, backend.LaunchContext{})
		if err == nil || !strings.Contains(err.Error(), test.want) {
			t.Fatalf("expected a %q error, got %v", test.want, err)
		}
	}
}

func TestRetiredProfileRemainsValidForExistingDispatch(t *testing.T) {
	isolateLaunchEnvironment(t)
	source := backend.LaunchContext{DisableDiscovery: true}
	configuredDriver, err := New(Config{}, source)
	if err != nil {
		t.Fatal(err)
	}
	driver := configuredDriver.(*Driver)
	if driver.Options.Profile != "sdk" {
		t.Fatalf("unexpected default profile %q", driver.Options.Profile)
	}
	options := p.DriverOptions{Profile: "sdk-minimal"}
	if err := driver.ValidateRegistration("", options); err == nil {
		t.Fatal("accepted sdk-minimal as a new Worker profile")
	}
	if profile, err := driver.validateConfig(p.SessionConfig{Options: options}); err != nil || profile != "sdk-minimal" {
		t.Fatalf("existing dispatch profile = %q, %v", profile, err)
	}
	t.Setenv("AMADEUS_DSH_PROFILE", "sdk-minimal")
	if _, err := New(Config{}, source); err == nil || !strings.Contains(err.Error(), "no longer offered") {
		t.Fatalf("retired deployment default was not rejected: %v", err)
	}
}
