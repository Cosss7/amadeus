package startup

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func isolateEnvironment(t *testing.T) {
	t.Helper()
	for _, entry := range os.Environ() {
		name, _, _ := strings.Cut(entry, "=")
		if strings.HasPrefix(name, "AMADEUS_") || name == "DSH_HOME" {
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
  database: 'data/ledger.db'
  engine: dsh
  gitBin: './tools/my git'
  roots: ['stored repo']
  dsh:
    command: ['./tools/custom node', '--flag', 'value with spaces']
    profile: file-profile
    provider: file-provider
    home: 'stored home'
`)
	t.Setenv("AMADEUS_DSH_PROFILE", "environment-profile")
	t.Setenv("AMADEUS_ADDR", "127.0.0.1:7803")
	t.Setenv("AMADEUS_WORK_DIR", "environment repo")
	config, err := Load(Options{File: filename, Addr: "127.0.0.1:7804", WorkDir: "cli repo"})
	if err != nil {
		t.Fatal(err)
	}
	base := filepath.Dir(filename)
	if config.Addr != "127.0.0.1:7804" || config.Database != filepath.Join(base, "data", "projects.db") ||
		config.Execution.Database != filepath.Join(base, "data", "ledger.db") {
		t.Fatalf("address or databases: %s %s %s", config.Addr, config.Database, config.Execution.Database)
	}
	if config.Execution.GitBin != filepath.Join(base, "tools", "my git") || !reflect.DeepEqual(config.Execution.Roots, []string{filepath.Join(cwd, "cli repo")}) {
		t.Fatalf("workspace configuration: git %q, roots %q", config.Execution.GitBin, config.Execution.Roots)
	}
	dsh := config.Execution.Dsh
	if !reflect.DeepEqual(dsh.Command, []string{filepath.Join(base, "tools", "custom node"), "--flag", "value with spaces"}) ||
		dsh.Home != filepath.Join(base, "stored home") || dsh.Profile != "environment-profile" || dsh.Provider != "file-provider" || dsh.Model != "deepseek-flash" {
		t.Fatalf("dsh settings: %+v", dsh)
	}
	t.Setenv("AMADEUS_DSH_BIN", "actual entry.js")
	t.Setenv("DSH_HOME", "dsh home")
	config, err = Load(Options{File: filename, NodeExecutable: "custom-node"})
	if err != nil {
		t.Fatal(err)
	}
	dsh = config.Execution.Dsh
	if !reflect.DeepEqual(dsh.Command, []string{"custom-node", filepath.Join(cwd, "actual entry.js")}) ||
		dsh.Home != filepath.Join(cwd, "dsh home") || dsh.Profile != "environment-profile" || dsh.Provider != "file-provider" {
		t.Fatalf("environment command and home overrides: %+v", dsh)
	}

	t.Setenv("AMADEUS_DSH_HOME", "amadeus dsh home")
	t.Setenv("AMADEUS_DSH_PROFILE", "")
	config, err = Load(Options{File: filename, NodeExecutable: "custom-node", Engine: "fake"})
	if err != nil {
		t.Fatal(err)
	}
	if config.Execution.Engine != "fake" || config.Execution.Dsh.Home != filepath.Join(cwd, "amadeus dsh home") || config.Execution.Dsh.Profile != "file-profile" {
		t.Fatalf("explicit engine or restored profile: %s, %+v", config.Execution.Engine, config.Execution.Dsh)
	}
}

func TestLoadOptionalDefaultAndExplicitPath(t *testing.T) {
	isolateEnvironment(t)
	cwd := t.TempDir()
	t.Chdir(cwd)
	config, err := Load(Options{})
	if err != nil {
		t.Fatal(err)
	}
	if config.Execution.Engine != "fake" || config.Execution.Database != filepath.Join(cwd, ".amadeus", "execution.db") || config.Execution.Roots[0] != cwd {
		t.Fatalf("default execution: %+v", config.Execution)
	}
	if _, err := Load(Options{File: DefaultFile}); err == nil {
		t.Fatal("explicitly requested missing config loaded successfully")
	}
	if _, err := os.Stat(DefaultFile); !os.IsNotExist(err) {
		t.Fatalf("loading created a deployment configuration: %v", err)
	}
}

func TestAuthorizationReloadIgnoresUnrelatedExecutionSettings(t *testing.T) {
	isolateEnvironment(t)
	t.Setenv("AMADEUS_MAX_CONCURRENT", "invalid")
	filename := writeConfiguration(t, "execution:\n  engine: dsh\n  roots: ['updated repo']\n")
	config, err := Load(Options{File: filename, AuthorizationOnly: true})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(config.Execution.Roots, []string{filepath.Join(filepath.Dir(filename), "updated repo")}) {
		t.Fatalf("updated roots: %q", config.Execution.Roots)
	}
	if _, err := Load(Options{File: filename}); err == nil || !strings.Contains(err.Error(), "AMADEUS_MAX_CONCURRENT") {
		t.Fatalf("invalid execution environment: %v", err)
	}
	t.Setenv("AMADEUS_MAX_CONCURRENT", "")
	if _, err := Load(Options{File: filename}); err == nil || !strings.Contains(err.Error(), "execution.dsh.command") {
		t.Fatalf("explicit dsh without command: %v", err)
	}
}

func TestLocalAddressAndDatabaseValidation(t *testing.T) {
	isolateEnvironment(t)
	for _, address := range []string{":7801", "0.0.0.0:7801", "[::]:7801", "example.test:7801"} {
		if _, err := Load(Options{Addr: address}); err == nil || !strings.Contains(err.Error(), "loopback") {
			t.Fatalf("non-local address %q: %v", address, err)
		}
	}
	if _, err := Load(Options{Addr: "[::1]:7801", DB: ":memory:", NodeDatabase: ":memory:"}); err != nil {
		t.Fatal(err)
	}
	database := filepath.Join(t.TempDir(), "same.db")
	if _, err := Load(Options{DB: database, NodeDatabase: database}); err == nil || !strings.Contains(err.Error(), "different files") {
		t.Fatalf("shared database: %v", err)
	}
}

func TestConfigErrorsDoNotExposeInputValues(t *testing.T) {
	isolateEnvironment(t)
	const secret = "a-value-that-must-not-appear-in-diagnostics"
	for _, test := range []struct {
		yaml string
		want string
	}{
		{"execution:\n  database: [" + secret + "]\n", "wrong type"},
		{"execution:\n  " + secret + ": 25\n", "unknown configuration field"},
		{"execution:\n  database: " + secret + "\n  database: duplicate\n", "duplicate configuration field"},
		{"execution:\n  database: " + secret + "\n---\nexecution: {}\n", "one YAML document"},
	} {
		_, err := Load(Options{File: writeConfiguration(t, test.yaml)})
		if err == nil || !strings.Contains(err.Error(), test.want) || strings.Contains(err.Error(), secret) {
			t.Fatalf("expected safe %s diagnostic, got %v", test.want, err)
		}
	}
}
