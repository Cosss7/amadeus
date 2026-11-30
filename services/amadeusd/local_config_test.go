package main

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/codex"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/dsh"
)

func isolateEnvironment(t *testing.T) {
	t.Helper()
	for _, entry := range os.Environ() {
		name, _, _ := strings.Cut(entry, "=")
		if strings.HasPrefix(name, "AMADEUS_") {
			t.Setenv(name, "")
		}
	}
}

func writeConfiguration(t *testing.T, data string) string {
	t.Helper()
	filename := filepath.Join(t.TempDir(), "config.yaml")
	if err := os.WriteFile(filename, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	return filename
}

func TestLoadMergesFieldsAndResolvesPathsAtTheirSource(t *testing.T) {
	isolateEnvironment(t)
	cwd := t.TempDir()
	t.Chdir(cwd)
	filename := writeConfiguration(t, `# launch in a separate working directory
addr: '127.0.0.1:7802'
database: 'data/projects.db'
execution:
  gitBin: './tools/my git'
  roots: ['stored repo']
`)
	t.Setenv("AMADEUS_ADDR", "127.0.0.1:7803")
	t.Setenv("AMADEUS_WORK_DIR", "environment repo")
	config, err := loadConfig(filename)
	if err != nil {
		t.Fatal(err)
	}
	base := filepath.Dir(filename)
	if config.Addr != "127.0.0.1:7803" || config.Database != filepath.Join(base, "data", "projects.db") {
		t.Fatalf("address or database: %s %s", config.Addr, config.Database)
	}
	if config.Execution.GitBin != filepath.Join(base, "tools", "my git") || !reflect.DeepEqual(config.Execution.Roots, []string{filepath.Join(cwd, "environment repo")}) {
		t.Fatalf("workspace configuration: git %q, roots %q", config.Execution.GitBin, config.Execution.Roots)
	}
	if config.Adapter.launch != (adapter.LaunchContext{WorkingDir: cwd, FileDir: base}) {
		t.Fatalf("adapter launch context: %+v", config.Adapter.launch)
	}

	t.Setenv("AMADEUS_ADDR", "")
	t.Setenv("AMADEUS_WORK_DIR", "")
	config, err = loadConfig(filename)
	if err != nil || config.Addr != "127.0.0.1:7802" || !reflect.DeepEqual(config.Execution.Roots, []string{filepath.Join(base, "stored repo")}) {
		t.Fatalf("configured address %q and roots %q: %v", config.Addr, config.Execution.Roots, err)
	}
}

func TestLoadDecodesAdapterSettings(t *testing.T) {
	isolateEnvironment(t)
	filename := writeConfiguration(t, `engines:
  codex:
    command: ['./tools/codex', app-server, '']
    home: codex home
    networkAccess: true
  dsh:
    command: [node, './tools/dsh entry.js']
    profile: ''
    provider: file-provider
`)
	config, err := loadConfig(filename)
	if err != nil {
		t.Fatal(err)
	}
	wantCodex := codex.Options{Command: []string{"./tools/codex", "app-server", ""}, Home: "codex home", NetworkAccess: true}
	if !reflect.DeepEqual(config.Adapter.Codex, wantCodex) {
		t.Fatalf("Codex configuration: %+v", config.Adapter.Codex)
	}
	wantDSH := dsh.Config{Command: []string{"node", "./tools/dsh entry.js"}, Profile: new(""), Provider: "file-provider"}
	if !reflect.DeepEqual(config.Adapter.DSH, wantDSH) {
		t.Fatalf("dsh configuration: %+v", config.Adapter.DSH)
	}
}

func TestLoadOptionalDefaultAndExplicitPath(t *testing.T) {
	isolateEnvironment(t)
	cwd := t.TempDir()
	t.Chdir(cwd)
	config, err := loadConfig("")
	if err != nil {
		t.Fatal(err)
	}
	if config.Database != filepath.Join(cwd, ".amadeus", "projects.db") || config.Execution.Roots[0] != cwd {
		t.Fatalf("default configuration: %+v", config)
	}
	if _, err := loadConfig(defaultConfigFile); err == nil {
		t.Fatal("explicitly requested missing config loaded successfully")
	}
	if _, err := os.Stat(defaultConfigFile); !os.IsNotExist(err) {
		t.Fatalf("loading created a deployment configuration: %v", err)
	}
}

func TestLoadRejectsInvalidExecutionSettings(t *testing.T) {
	isolateEnvironment(t)
	t.Setenv("AMADEUS_MAX_CONCURRENT", "invalid")
	filename := writeConfiguration(t, "execution:\n  maxConcurrent: 0\n")
	if _, err := loadConfig(filename); err == nil || !strings.Contains(err.Error(), "AMADEUS_MAX_CONCURRENT") {
		t.Fatalf("invalid execution environment: %v", err)
	}
	t.Setenv("AMADEUS_MAX_CONCURRENT", "")
	if _, err := loadConfig(filename); err == nil || !strings.Contains(err.Error(), "execution.maxConcurrent") {
		t.Fatalf("zero execution concurrency: %v", err)
	}
}

func TestLocalAddressAndDatabaseValidation(t *testing.T) {
	isolateEnvironment(t)
	for _, address := range []string{":7801", "0.0.0.0:7801", "[::]:7801", "example.test:7801"} {
		t.Setenv("AMADEUS_ADDR", address)
		if _, err := loadConfig(""); err == nil || !strings.Contains(err.Error(), "loopback") {
			t.Fatalf("non-local address %q: %v", address, err)
		}
	}
	t.Setenv("AMADEUS_ADDR", "")
	config, err := loadConfig(writeConfiguration(t, "addr: '[::1]:7801'\ndatabase: ':memory:'\n"))
	if err != nil {
		t.Fatal(err)
	}
	if config.Database != ":memory:" {
		t.Fatalf("in-memory database path changed: %q", config.Database)
	}
	if _, err := loadConfig(writeConfiguration(t, "database: ''\n")); err == nil || !strings.Contains(err.Error(), "database is required") {
		t.Fatalf("empty database: %v", err)
	}
}

func TestConfigErrorsDoNotExposeInputValues(t *testing.T) {
	isolateEnvironment(t)
	const secret = "a-value-that-must-not-appear-in-diagnostics"
	for _, test := range []struct {
		yaml string
		want string
	}{
		{"database: [" + secret + "]\n", "wrong type"},
		{"execution:\n  database: " + secret + "\n", "unknown configuration field"},
		{"execution:\n  " + secret + ": 25\n", "unknown configuration field"},
		{"database: " + secret + "\ndatabase: duplicate\n", "duplicate configuration field"},
		{"database: " + secret + "\n---\nexecution: {}\n", "one YAML document"},
		{"engines: [" + secret + "]\n", "wrong type"},
		{"engines:\n  " + secret + ": {}\n", "line 2: unknown configuration field"},
		{"engines:\n  " + secret + ": {}\n  " + secret + ": {}\n", "duplicate configuration field"},
		{"engines:\n  codex:\n    networkAccess: " + secret + "\n", "wrong type"},
		{"engines:\n  codex:\n    networkAccess: 'on'\n", "line 3: configuration value has the wrong type"},
		{"engines:\n  codex:\n    command: [null, " + secret + "]\n", "line 3: configuration value has the wrong type"},
		{"engines:\n  dsh:\n    command: [node, true, " + secret + "]\n", "line 3: configuration value has the wrong type"},
		{"engines:\n  dsh:\n    profile: " + secret + "\n    profile: sdk\n", "duplicate configuration field"},
	} {
		_, err := loadConfig(writeConfiguration(t, test.yaml))
		if err == nil || !strings.Contains(err.Error(), test.want) || strings.Contains(err.Error(), secret) {
			t.Fatalf("expected safe %s diagnostic, got %v", test.want, err)
		}
	}
}
