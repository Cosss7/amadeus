// Package startup resolves deployment settings and hands typed values to service entry points.
package startup

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"

	"gopkg.in/yaml.v3"
)

const DefaultFile = ".amadeus/config.yaml"

type Config struct {
	Launcher     Launcher     `json:"launcher" yaml:"launcher"`
	ControlPlane ControlPlane `json:"controlPlane" yaml:"controlPlane"`
	Node         Node         `json:"node" yaml:"node"`
}

type Launcher struct {
	WithNode bool `json:"withNode" yaml:"withNode"`
}

type ControlPlane struct {
	Addr     string `json:"addr" yaml:"addr"`
	Database string `json:"database" yaml:"database"`
}

type Node struct {
	NodeID        string    `json:"nodeId" yaml:"nodeId"`
	Name          string    `json:"name" yaml:"name"`
	URL           string    `json:"url" yaml:"url"`
	Token         string    `json:"token" yaml:"token"`
	Database      string    `json:"database" yaml:"database"`
	MaxConcurrent int       `json:"maxConcurrent" yaml:"maxConcurrent"`
	Roots         []string  `json:"roots" yaml:"roots"`
	Projects      []Project `json:"projects" yaml:"projects"`
	AutoProjects  bool      `json:"autoProjects" yaml:"autoProjects"`
	Engine        string    `json:"engine" yaml:"engine"`
	GitBin        string    `json:"gitBin" yaml:"gitBin"`
	Dsh           Dsh       `json:"dsh" yaml:"dsh"`
}

type Project struct {
	ID         string `json:"id" yaml:"id"`
	Repository string `json:"repository" yaml:"repository"`
}

type Dsh struct {
	Command  []string `json:"command" yaml:"command"`
	Profile  string   `json:"profile" yaml:"profile"`
	Provider string   `json:"provider" yaml:"provider"`
	Model    string   `json:"model" yaml:"model"`
	Home     string   `json:"home" yaml:"home"`
}

// Options lists the explicit process entry overrides. An empty File selects
// the optional configuration at DefaultFile in the invocation directory.
type Options struct {
	File              string
	Managed           bool
	ControlOnly       bool
	AuthorizationOnly bool
	Addr              string
	DB                string
	NodeDatabase      string
	WorkDir           string
	Engine            string
	NoNode            bool
	NodeExecutable    string
}

func Load(options Options) (Config, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return Config{}, err
	}
	config := defaults(cwd, options.Managed)
	filename := options.File
	if filename == "" {
		filename = DefaultFile
	}
	filename = resolvePath(cwd, filename)
	data, err := os.ReadFile(filename)
	if err == nil {
		if err := decodeConfig(data, &config); err != nil {
			return Config{}, fmt.Errorf("deployment configuration %q: %w", filename, err)
		}
		config.resolveFilePaths(filepath.Dir(filename))
	} else if options.File != "" || !errors.Is(err, os.ErrNotExist) {
		return Config{}, fmt.Errorf("read deployment configuration: %w", err)
	}
	if options.AuthorizationOnly {
		if err := applyAuthorizationOverrides(&config.Node, cwd, options.WorkDir); err != nil {
			return Config{}, err
		}
		return config, nil
	}
	if value := os.Getenv("AMADEUS_CONTROL_ADDR"); value != "" {
		config.ControlPlane.Addr = value
	}
	if value := os.Getenv("AMADEUS_CONTROL_DB"); value != "" {
		config.ControlPlane.Database = resolveDatabase(cwd, value)
	}
	if options.Addr != "" {
		config.ControlPlane.Addr = options.Addr
	}
	if options.DB != "" {
		config.ControlPlane.Database = resolveDatabase(cwd, options.DB)
	}
	if options.NoNode {
		config.Launcher.WithNode = false
	} else if options.Managed && !options.ControlOnly {
		if err := envBool("AMADEUS_WITH_NODE", &config.Launcher.WithNode); err != nil {
			return Config{}, err
		}
		if config.Node.NodeID == "" && config.Node.Token == "" {
			config.Launcher.WithNode = false
		}
	}
	if options.ControlOnly || options.Managed && !config.Launcher.WithNode {
		return config, nil
	}
	if err := applyNodeEnvironment(&config.Node, cwd, options.NodeExecutable, options.Managed); err != nil {
		return Config{}, err
	}
	if err := applyAuthorizationOverrides(&config.Node, cwd, options.WorkDir); err != nil {
		return Config{}, err
	}
	if options.NodeDatabase != "" {
		config.Node.Database = resolveDatabase(cwd, options.NodeDatabase)
	}
	if options.Engine != "" {
		config.Node.Engine = options.Engine
	}
	if config.Node.GitBin == "" {
		config.Node.GitBin = defaultGit()
	}
	return config, nil
}

func defaults(cwd string, managed bool) Config {
	name, _ := os.Hostname()
	if name == "" {
		name = "amadeusd"
	}
	home, _ := os.UserHomeDir()
	if home != "" {
		home = filepath.Join(home, ".dsh")
	}
	return Config{
		Launcher:     Launcher{WithNode: true},
		ControlPlane: ControlPlane{Addr: "127.0.0.1:7801", Database: filepath.Join(cwd, ".amadeus", "control-plane.db")},
		Node: Node{
			Name:          name,
			Database:      filepath.Join(cwd, ".amadeus", "amadeusd.db"),
			MaxConcurrent: 4,
			Roots:         []string{cwd},
			Projects:      []Project{},
			AutoProjects:  managed,
			Engine:        "fake",
			Dsh:           Dsh{Profile: "sdk-minimal", Provider: "deepseek-official", Model: "deepseek-flash", Home: home},
		},
	}
}

func decodeConfig(data []byte, config *Config) error {
	decoder := yaml.NewDecoder(bytes.NewReader(data))
	decoder.KnownFields(true)
	if err := decoder.Decode(config); err != nil {
		if errors.Is(err, io.EOF) {
			return nil
		}
		return yamlDiagnostic(err)
	}
	var extra yaml.Node
	if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) {
		return errors.New("expected one YAML document")
	}
	return nil
}

// The YAML decoder can quote input values in diagnostics. Keep their location
// and schema error without repeating the contents of the source file.
var yamlLine = regexp.MustCompile(`\bline [0-9]+\b`)

func yamlDiagnostic(err error) error {
	location := yamlLine.FindString(err.Error())
	issue := "invalid YAML syntax"
	var typed *yaml.TypeError
	if errors.As(err, &typed) {
		switch detail := typed.Errors[0]; {
		case strings.Contains(detail, "not found in type"):
			issue = "unknown configuration field"
		case strings.Contains(detail, "already defined"):
			issue = "duplicate configuration field"
		default:
			issue = "configuration value has the wrong type"
		}
	}
	if location != "" {
		return fmt.Errorf("%s: %s", location, issue)
	}
	return errors.New(issue)
}

func (config *Config) resolveFilePaths(dir string) {
	config.ControlPlane.Database = resolveDatabase(dir, config.ControlPlane.Database)
	config.Node.Database = resolveDatabase(dir, config.Node.Database)
	for i, root := range config.Node.Roots {
		config.Node.Roots[i] = resolvePath(dir, root)
	}
	for i := range config.Node.Projects {
		project := &config.Node.Projects[i]
		project.Repository = resolvePath(dir, project.Repository)
	}
	config.Node.GitBin = resolveExecutable(dir, config.Node.GitBin)
	if len(config.Node.Dsh.Command) != 0 {
		config.Node.Dsh.Command[0] = resolveExecutable(dir, config.Node.Dsh.Command[0])
	}
	config.Node.Dsh.Home = resolvePath(dir, config.Node.Dsh.Home)
}

func applyNodeEnvironment(node *Node, cwd, nodeExecutable string, managed bool) error {
	if !managed {
		if value := os.Getenv("AMADEUS_NODE_ID"); value != "" {
			node.NodeID = value
		}
		if value := os.Getenv("AMADEUS_NODE_URL"); value != "" {
			node.URL = value
		}
		if value := os.Getenv("AMADEUS_NODE_TOKEN"); value != "" {
			node.Token = value
		}
	}
	for _, entry := range []struct {
		name   string
		target *string
	}{
		{"AMADEUS_NODE_NAME", &node.Name},
		{"AMADEUS_ENGINE", &node.Engine},
		{"AMADEUS_DSH_PROFILE", &node.Dsh.Profile},
		{"AMADEUS_DSH_PROVIDER", &node.Dsh.Provider},
		{"AMADEUS_DSH_MODEL", &node.Dsh.Model},
	} {
		if value := os.Getenv(entry.name); value != "" {
			*entry.target = value
		}
	}
	if value := os.Getenv("AMADEUS_NODE_DB"); value != "" {
		node.Database = resolveDatabase(cwd, value)
	}
	if value := os.Getenv("AMADEUS_NODE_MAX_CONCURRENT"); value != "" {
		capacity, err := strconv.Atoi(value)
		if err != nil {
			return errors.New("AMADEUS_NODE_MAX_CONCURRENT requires an integer")
		}
		node.MaxConcurrent = capacity
	}
	if value := os.Getenv("AMADEUS_GIT_BIN"); value != "" {
		node.GitBin = resolveExecutable(cwd, value)
	}
	if value := os.Getenv("AMADEUS_DSH_BIN"); value != "" {
		if nodeExecutable == "" {
			nodeExecutable = "node"
			if binary, err := exec.LookPath(nodeExecutable); err == nil {
				nodeExecutable = binary
			}
		}
		node.Dsh.Command = []string{resolveExecutable(cwd, nodeExecutable), resolvePath(cwd, value)}
	}
	home := os.Getenv("AMADEUS_DSH_HOME")
	if home == "" {
		home = os.Getenv("DSH_HOME")
	}
	if home != "" {
		node.Dsh.Home = resolvePath(cwd, home)
	}
	return nil
}

func applyAuthorizationOverrides(node *Node, cwd, workDir string) error {
	if err := envBool("AMADEUS_NODE_AUTO_PROJECTS", &node.AutoProjects); err != nil {
		return err
	}
	if workDir == "" {
		workDir = os.Getenv("AMADEUS_WORK_DIR")
	}
	if workDir != "" {
		node.Roots = []string{resolvePath(cwd, workDir)}
	}
	return nil
}

func envBool(name string, target *bool) error {
	if value := os.Getenv(name); value != "" {
		parsed, err := strconv.ParseBool(value)
		if err != nil {
			return fmt.Errorf("%s requires a boolean", name)
		}
		*target = parsed
	}
	return nil
}

func resolvePath(dir, value string) string {
	if value == "" || filepath.IsAbs(value) {
		return value
	}
	return filepath.Join(dir, value)
}

func resolveDatabase(dir, value string) string {
	if value == ":memory:" {
		return value
	}
	return resolvePath(dir, value)
}

func resolveExecutable(dir, value string) string {
	if strings.ContainsAny(value, `/\`) {
		return resolvePath(dir, value)
	}
	return value
}

func defaultGit() string {
	if runtime.GOOS == "windows" {
		programFiles := os.Getenv("ProgramFiles")
		if programFiles == "" {
			programFiles = "C:/Program Files"
		}
		candidate := filepath.Join(programFiles, "Git", "cmd", "git.exe")
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return candidate
		}
	}
	if binary, err := exec.LookPath("git"); err == nil {
		return binary
	}
	return "git"
}

func (config ControlPlane) Validate() error {
	_, port, err := net.SplitHostPort(config.Addr)
	number, portErr := strconv.Atoi(port)
	if err != nil || portErr != nil || number < 1 || number > 65535 {
		return errors.New("controlPlane.addr requires HOST:PORT with a port from 1 to 65535")
	}
	if config.Database == "" {
		return errors.New("controlPlane.database is required")
	}
	return nil
}

func (node Node) Validate(managed bool) error {
	switch {
	case strings.TrimSpace(node.Name) == "":
		return errors.New("node.name is required")
	case node.Database == "":
		return errors.New("node.database is required")
	case node.MaxConcurrent < 1:
		return errors.New("node.maxConcurrent requires a positive integer")
	case len(node.Roots) == 0:
		return errors.New("node.roots requires at least one directory")
	case node.Engine != "fake" && node.Engine != "dsh":
		return errors.New("node.engine must be fake or dsh")
	case node.Engine == "dsh" && (len(node.Dsh.Command) == 0 || strings.TrimSpace(node.Dsh.Command[0]) == ""):
		return errors.New("node.dsh.command requires a launch command when node.engine is dsh")
	case node.Engine == "dsh" && node.Dsh.Home == "":
		return errors.New("node.dsh.home requires a directory when the system user home cannot be determined")
	}
	for _, root := range node.Roots {
		if root == "" {
			return errors.New("node.roots entries must be directory paths")
		}
	}
	if managed {
		return node.validateCredentials()
	}
	return node.ValidateIdentity()
}

func (node Node) validateCredentials() error {
	if strings.TrimSpace(node.NodeID) == "" {
		return errors.New("node.nodeId is required")
	}
	if len(node.Token) < 32 || strings.TrimSpace(node.Token) != node.Token || strings.ContainsAny(node.Token, "\r\n") {
		return errors.New("node.token requires at least 32 characters and cannot contain surrounding whitespace or newlines")
	}
	return nil
}

// ValidateIdentity checks the credentials and address required by a running node.
// The managed launcher supplies the address after configuration resolution.
func (node Node) ValidateIdentity() error {
	if err := node.validateCredentials(); err != nil {
		return err
	}
	u, err := url.Parse(node.URL)
	if err != nil || (u.Scheme != "ws" && u.Scheme != "wss") || u.Hostname() == "" || u.User != nil || u.Fragment != "" {
		return errors.New("node.url requires a ws or wss control-plane URL without user information or a fragment")
	}
	return nil
}
