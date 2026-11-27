// Package startup resolves deployment settings and hands typed values to service entry points.
package startup

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"net"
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
	Addr      string    `json:"addr" yaml:"addr"`
	Database  string    `json:"database" yaml:"database"`
	Execution Execution `json:"execution" yaml:"execution"`
}

type Execution struct {
	MaxConcurrent int      `json:"maxConcurrent" yaml:"maxConcurrent"`
	Roots         []string `json:"roots" yaml:"roots"`
	GitBin        string   `json:"gitBin" yaml:"gitBin"`
	Dsh           Dsh      `json:"dsh" yaml:"dsh"`
}

type Dsh struct {
	Command     []string                       `json:"command" yaml:"command"`
	EntryScript string                         `json:"entryScript,omitempty" yaml:"-"`
	Profile     string                         `json:"profile" yaml:"profile"`
	Provider    string                         `json:"provider" yaml:"provider"`
	Model       string                         `json:"model" yaml:"model"`
	Home        string                         `json:"home" yaml:"home"`
	Models      map[string]map[string][]string `json:"models,omitempty" yaml:"models"`
}

// Options lists the explicit process entry overrides. An empty File selects
// the optional configuration at DefaultFile in the invocation directory.
type Options struct {
	File           string
	Addr           string
	DB             string
	WorkDir        string
	NodeExecutable string
}

func Load(options Options) (Config, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return Config{}, err
	}
	config := defaults(cwd)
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
	if value := os.Getenv("AMADEUS_ADDR"); value != "" {
		config.Addr = value
	}
	if value := os.Getenv("AMADEUS_DB"); value != "" {
		config.Database = resolveDatabase(cwd, value)
	}
	if options.Addr != "" {
		config.Addr = options.Addr
	}
	if options.DB != "" {
		config.Database = resolveDatabase(cwd, options.DB)
	}
	if err := applyExecutionEnvironment(&config.Execution, cwd, options.NodeExecutable); err != nil {
		return Config{}, err
	}
	applyRootOverride(&config.Execution, cwd, options.WorkDir)
	if config.Execution.GitBin == "" {
		config.Execution.GitBin = defaultGit()
	}
	return config, config.Validate()
}

func defaults(cwd string) Config {
	home, _ := os.UserHomeDir()
	roots := []string{cwd}
	dshHome := ""
	if home != "" {
		dshHome = filepath.Join(home, ".dsh")
		if home != cwd {
			roots = append(roots, home)
		}
	}
	return Config{
		Addr:     "127.0.0.1:7801",
		Database: filepath.Join(cwd, ".amadeus", "projects.db"),
		Execution: Execution{
			MaxConcurrent: 4,
			Roots:         roots,
			Dsh:           Dsh{Profile: "sdk-minimal", Provider: "deepseek-official", Model: "deepseek-flash", Home: dshHome},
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
	config.Database = resolveDatabase(dir, config.Database)
	execution := &config.Execution
	for i, root := range execution.Roots {
		execution.Roots[i] = resolvePath(dir, root)
	}
	execution.GitBin = resolveExecutable(dir, execution.GitBin)
	command := execution.Dsh.Command
	if len(command) != 0 {
		command[0] = resolveExecutable(dir, command[0])
	}
	if len(command) > 1 && command[1] != "" && !strings.HasPrefix(command[1], "-") {
		switch strings.ToLower(filepath.Base(command[0])) {
		case "node", "node.exe", "nodejs":
			command[1] = resolvePath(dir, command[1])
			execution.Dsh.EntryScript = command[1]
		}
	}
	execution.Dsh.Home = resolvePath(dir, execution.Dsh.Home)
}

func applyExecutionEnvironment(execution *Execution, cwd, nodeExecutable string) error {
	for _, entry := range []struct {
		name   string
		target *string
	}{
		{"AMADEUS_DSH_PROFILE", &execution.Dsh.Profile},
		{"AMADEUS_DSH_PROVIDER", &execution.Dsh.Provider},
		{"AMADEUS_DSH_MODEL", &execution.Dsh.Model},
	} {
		if value := os.Getenv(entry.name); value != "" {
			*entry.target = value
		}
	}
	if value := os.Getenv("AMADEUS_MAX_CONCURRENT"); value != "" {
		capacity, err := strconv.Atoi(value)
		if err != nil {
			return errors.New("AMADEUS_MAX_CONCURRENT requires an integer")
		}
		execution.MaxConcurrent = capacity
	}
	if value := os.Getenv("AMADEUS_GIT_BIN"); value != "" {
		execution.GitBin = resolveExecutable(cwd, value)
	}
	if value := os.Getenv("AMADEUS_DSH_BIN"); value != "" {
		if nodeExecutable == "" {
			nodeExecutable = "node"
			if binary, err := exec.LookPath(nodeExecutable); err == nil {
				nodeExecutable = binary
			}
		}
		execution.Dsh.EntryScript = resolvePath(cwd, value)
		execution.Dsh.Command = []string{resolveExecutable(cwd, nodeExecutable), execution.Dsh.EntryScript}
	}
	home := os.Getenv("AMADEUS_DSH_HOME")
	if home == "" {
		home = os.Getenv("DSH_HOME")
	}
	if home != "" {
		execution.Dsh.Home = resolvePath(cwd, home)
	}
	return nil
}

func applyRootOverride(execution *Execution, cwd, workDir string) {
	if workDir == "" {
		workDir = os.Getenv("AMADEUS_WORK_DIR")
	}
	if workDir != "" {
		execution.Roots = []string{resolvePath(cwd, workDir)}
	}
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

func (config Config) Validate() error {
	host, port, err := net.SplitHostPort(config.Addr)
	number, portErr := strconv.Atoi(port)
	if err != nil || portErr != nil || number < 1 || number > 65535 {
		return errors.New("addr requires HOST:PORT with a port from 1 to 65535")
	}
	if !net.ParseIP(host).IsLoopback() {
		return errors.New("addr must use a loopback IP address")
	}
	if config.Database == "" {
		return errors.New("database is required")
	}
	return config.Execution.validate()
}

func (execution Execution) validate() error {
	if execution.MaxConcurrent < 1 {
		return errors.New("execution.maxConcurrent requires a positive integer")
	}
	if len(execution.Dsh.Command) > 0 {
		if strings.TrimSpace(execution.Dsh.Command[0]) == "" {
			return errors.New("execution.dsh.command requires a launch program as its first entry")
		}
		if execution.Dsh.Home == "" {
			return errors.New("execution.dsh.home requires a directory when the system user home cannot be determined")
		}
	}
	for profile, models := range execution.Dsh.Models {
		if invalidCatalogValue(profile) {
			return errors.New("execution.dsh.models requires a profile name")
		}
		for model, efforts := range models {
			if invalidCatalogValue(model) {
				return errors.New("execution.dsh.models requires a model ID")
			}
			seen := make(map[string]bool, len(efforts))
			for _, effort := range efforts {
				if invalidCatalogValue(effort) || seen[effort] {
					return errors.New("execution.dsh.models requires distinct, nonempty reasoning efforts per model")
				}
				seen[effort] = true
			}
		}
	}
	return validateRoots(execution.Roots)
}

func invalidCatalogValue(value string) bool {
	return value == "" || value != strings.TrimSpace(value)
}

func validateRoots(roots []string) error {
	if len(roots) == 0 {
		return errors.New("execution.roots requires at least one directory")
	}
	for _, root := range roots {
		if root == "" {
			return errors.New("execution.roots entries must be directory paths")
		}
	}
	return nil
}
