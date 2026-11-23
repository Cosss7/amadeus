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
controlPlane:
  addr: '127.0.0.1:7802'
  database: 'data/control plane.db'
node:
  nodeId: file-node
  token: file-issued-token-with-32-characters
  engine: dsh
  gitBin: './tools/my git'
  roots: ['stored repo']
  projects:
    - id: one
      repository: 'stored repo/project one'
  dsh:
    command: ['./tools/custom node', '--flag', 'value with spaces']
    profile: file-profile
    provider: file-provider
    home: 'stored home'
`)
	t.Setenv("AMADEUS_DSH_PROFILE", "environment-profile")
	t.Setenv("AMADEUS_CONTROL_ADDR", "127.0.0.1:7803")
	t.Setenv("AMADEUS_WORK_DIR", "environment repo")
	t.Setenv("AMADEUS_NODE_ID", "environment-node")
	t.Setenv("AMADEUS_NODE_TOKEN", "environment-token-with-32-characters")
	t.Setenv("AMADEUS_NODE_URL", "wss://example.test/ws")
	config, err := Load(Options{File: filename, Managed: true, Addr: "127.0.0.1:7804", WorkDir: "cli repo"})
	if err != nil {
		t.Fatal(err)
	}
	base := filepath.Dir(filename)
	if config.ControlPlane != (ControlPlane{Addr: "127.0.0.1:7804", Database: filepath.Join(base, "data", "control plane.db")}) {
		t.Fatalf("control plane: %+v", config.ControlPlane)
	}
	if !config.Launcher.WithNode || config.Node.NodeID != "file-node" || config.Node.Token != "file-issued-token-with-32-characters" || config.Node.URL != "" {
		t.Fatal("managed node did not use deployment credentials and defer URL selection")
	}
	if config.Node.GitBin != filepath.Join(base, "tools", "my git") || !reflect.DeepEqual(config.Node.Roots, []string{filepath.Join(cwd, "cli repo")}) {
		t.Fatalf("node workspace configuration: git %q, roots %q", config.Node.GitBin, config.Node.Roots)
	}
	if !reflect.DeepEqual(config.Node.Projects, []Project{{ID: "one", Repository: filepath.Join(base, "stored repo", "project one")}}) {
		t.Fatalf("project repositories: %+v", config.Node.Projects)
	}
	dsh := config.Node.Dsh
	if !reflect.DeepEqual(dsh.Command, []string{filepath.Join(base, "tools", "custom node"), "--flag", "value with spaces"}) ||
		dsh.Home != filepath.Join(base, "stored home") || dsh.Profile != "environment-profile" || dsh.Provider != "file-provider" || dsh.Model != "deepseek-flash" {
		t.Fatalf("dsh settings: %+v", dsh)
	}
	if err := config.Node.Validate(true); err != nil {
		t.Fatal(err)
	}
	if !config.Node.AutoProjects {
		t.Fatal("managed node did not default to automatic authorization")
	}

	t.Setenv("AMADEUS_DSH_BIN", "actual entry.js")
	t.Setenv("DSH_HOME", "dsh home")
	config, err = Load(Options{File: filename, NodeExecutable: "custom-node"})
	if err != nil {
		t.Fatal(err)
	}
	dsh = config.Node.Dsh
	if !reflect.DeepEqual(dsh.Command, []string{"custom-node", filepath.Join(cwd, "actual entry.js")}) ||
		dsh.Home != filepath.Join(cwd, "dsh home") || dsh.Profile != "environment-profile" || dsh.Provider != "file-provider" {
		t.Fatalf("environment command and home overrides: %+v", dsh)
	}
	if config.Node.AutoProjects {
		t.Fatal("standalone node defaulted to automatic authorization")
	}
	if config.Node.NodeID != "environment-node" || config.Node.Token != "environment-token-with-32-characters" || config.Node.URL != "wss://example.test/ws" {
		t.Fatal("standalone node did not apply environment credentials and URL")
	}

	t.Setenv("AMADEUS_DSH_HOME", "amadeus dsh home")
	t.Setenv("AMADEUS_DSH_PROFILE", "")
	config, err = Load(Options{File: filename, NodeExecutable: "custom-node", Engine: "fake"})
	if err != nil {
		t.Fatal(err)
	}
	if config.Node.Engine != "fake" || config.Node.Dsh.Home != filepath.Join(cwd, "amadeus dsh home") || config.Node.Dsh.Profile != "file-profile" {
		t.Fatalf("explicit engine or restored profile: %s, %+v", config.Node.Engine, config.Node.Dsh)
	}
}

func TestLoadOptionalDefaultAndExplicitPath(t *testing.T) {
	isolateEnvironment(t)
	cwd := t.TempDir()
	t.Chdir(cwd)
	config, err := Load(Options{Managed: true})
	if err != nil {
		t.Fatal(err)
	}
	if config.Launcher.WithNode {
		t.Fatal("a managed launcher without credentials started a node")
	}
	if config.Node.Engine != "fake" || config.Node.Database != filepath.Join(cwd, ".amadeus", "amadeusd.db") {
		t.Fatalf("default node engine or database: %s, %s", config.Node.Engine, config.Node.Database)
	}
	if _, err := Load(Options{File: DefaultFile}); err == nil {
		t.Fatal("explicitly requested missing config loaded successfully")
	}
	if _, err := os.Stat(DefaultFile); !os.IsNotExist(err) {
		t.Fatalf("loading created a deployment configuration: %v", err)
	}
}

func TestControlOnlyIgnoresNodeEnvironmentAndValidation(t *testing.T) {
	isolateEnvironment(t)
	t.Setenv("AMADEUS_NODE_MAX_CONCURRENT", "invalid")
	filename := writeConfiguration(t, "node:\n  engine: dsh\n")
	config, err := Load(Options{File: filename, ControlOnly: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := config.ControlPlane.Validate(); err != nil {
		t.Fatal(err)
	}
	if err := config.Node.Validate(true); err == nil || !strings.Contains(err.Error(), "node.dsh.command") {
		t.Fatalf("explicit dsh without command: %v", err)
	}
	if _, err := Load(Options{File: filename}); err == nil || !strings.Contains(err.Error(), "AMADEUS_NODE_MAX_CONCURRENT") {
		t.Fatalf("invalid node environment: %v", err)
	}
}

func TestConfigErrorsDoNotExposeCredentials(t *testing.T) {
	isolateEnvironment(t)
	const secret = "a-value-that-must-not-appear-in-diagnostics"
	for _, test := range []struct {
		yaml string
		want string
	}{
		{"node:\n  token: [" + secret + "]\n", "wrong type"},
		{"node:\n  " + secret + ": 25\n", "unknown configuration field"},
		{"node:\n  token: " + secret + "\n  token: duplicate\n", "duplicate configuration field"},
		{"node:\n  token: " + secret + "\n---\nnode: {}\n", "one YAML document"},
	} {
		_, err := Load(Options{File: writeConfiguration(t, test.yaml)})
		if err == nil || !strings.Contains(err.Error(), test.want) || strings.Contains(err.Error(), secret) {
			t.Fatalf("expected safe %s diagnostic, got %v", test.want, err)
		}
	}
}
