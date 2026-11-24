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
	Database      string   `json:"database" yaml:"database"`
	MaxConcurrent int      `json:"maxConcurrent" yaml:"maxConcurrent"`
	Roots         []string `json:"roots" yaml:"roots"`
	Engine        string   `json:"engine" yaml:"engine"`
	GitBin        string   `json:"gitBin" yaml:"gitBin"`
	Dsh           Dsh      `json:"dsh" yaml:"dsh"`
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
	AuthorizationOnly bool
	Addr              string
	DB                string
	NodeDatabase      string
	WorkDir           string
	Engine            string
	NodeExecutable    string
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
	if options.AuthorizationOnly {
		applyRootOverride(&config.Execution, cwd, options.WorkDir)
		return config, validateRoots(config.Execution.Roots)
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
	if options.NodeDatabase != "" {
		config.Execution.Database = resolveDatabase(cwd, options.NodeDatabase)
	}
	if options.Engine != "" {
		config.Execution.Engine = options.Engine
	}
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
			Database:      filepath.Join(cwd, ".amadeus", "execution.db"),
			MaxConcurrent: 4,
			Roots:         roots,
			Engine:        "fake",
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
	execution.Database = resolveDatabase(dir, execution.Database)
	for i, root := range execution.Roots {
		execution.Roots[i] = resolvePath(dir, root)
	}
	execution.GitBin = resolveExecutable(dir, execution.GitBin)
	if len(execution.Dsh.Command) != 0 {
		execution.Dsh.Command[0] = resolveExecutable(dir, execution.Dsh.Command[0])
	}
	execution.Dsh.Home = resolvePath(dir, execution.Dsh.Home)
}

func applyExecutionEnvironment(execution *Execution, cwd, nodeExecutable string) error {
	for _, entry := range []struct {
		name   string
		target *string
	}{
		{"AMADEUS_ENGINE", &execution.Engine},
		{"AMADEUS_DSH_PROFILE", &execution.Dsh.Profile},
		{"AMADEUS_DSH_PROVIDER", &execution.Dsh.Provider},
		{"AMADEUS_DSH_MODEL", &execution.Dsh.Model},
	} {
		if value := os.Getenv(entry.name); value != "" {
			*entry.target = value
		}
	}
	if value := os.Getenv("AMADEUS_EXECUTION_DB"); value != "" {
		execution.Database = resolveDatabase(cwd, value)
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
		execution.Dsh.Command = []string{resolveExecutable(cwd, nodeExecutable), resolvePath(cwd, value)}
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
	if config.Database != ":memory:" && sameDatabase(config.Database, config.Execution.Database) {
		return errors.New("database and execution.database must use different files")
	}
	return config.Execution.validate()
}

func sameDatabase(first, second string) bool {
	first, second = filepath.Clean(first), filepath.Clean(second)
	if first == second || runtime.GOOS == "windows" && strings.EqualFold(first, second) {
		return true
	}
	firstFile, firstErr := os.Stat(first)
	secondFile, secondErr := os.Stat(second)
	return firstErr == nil && secondErr == nil && os.SameFile(firstFile, secondFile)
}

func (execution Execution) validate() error {
	switch {
	case execution.Database == "":
		return errors.New("execution.database is required")
	case execution.MaxConcurrent < 1:
		return errors.New("execution.maxConcurrent requires a positive integer")
	case execution.Engine != "fake" && execution.Engine != "dsh":
		return errors.New("execution.engine must be fake or dsh")
	case execution.Engine == "dsh" && (len(execution.Dsh.Command) == 0 || strings.TrimSpace(execution.Dsh.Command[0]) == ""):
		return errors.New("execution.dsh.command requires a launch command when execution.engine is dsh")
	case execution.Engine == "dsh" && execution.Dsh.Home == "":
		return errors.New("execution.dsh.home requires a directory when the system user home cannot be determined")
	}
	return validateRoots(execution.Roots)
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
