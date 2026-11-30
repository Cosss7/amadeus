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
	Addr         string        `json:"addr" yaml:"addr"`
	Database     string        `json:"database" yaml:"database"`
	Execution    Execution     `json:"execution" yaml:"execution"`
	Engines      EngineConfigs `json:"engines,omitempty" yaml:"engines"`
	EngineSource EngineSource  `json:"-" yaml:"-"`
}

type Execution struct {
	MaxConcurrent int      `json:"maxConcurrent" yaml:"maxConcurrent"`
	Roots         []string `json:"roots" yaml:"roots"`
	GitBin        string   `json:"gitBin" yaml:"gitBin"`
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
	filename = ResolvePath(cwd, filename)
	config.EngineSource = EngineSource{
		WorkingDir:       cwd,
		FileDir:          filepath.Dir(filename),
		NodeExecutable:   options.NodeExecutable,
		DisableDiscovery: os.Getenv("AMADEUS_DISABLE_ENGINE_DISCOVERY") == "1",
	}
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
	if err := applyExecutionEnvironment(&config.Execution, cwd); err != nil {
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
	if home != "" && home != cwd {
		roots = append(roots, home)
	}
	return Config{
		Addr:     "127.0.0.1:7801",
		Database: filepath.Join(cwd, ".amadeus", "projects.db"),
		Execution: Execution{
			MaxConcurrent: 4,
			Roots:         roots,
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
		execution.Roots[i] = ResolvePath(dir, root)
	}
	execution.GitBin = ResolveExecutable(dir, execution.GitBin)
}

func applyExecutionEnvironment(execution *Execution, cwd string) error {
	if value := os.Getenv("AMADEUS_MAX_CONCURRENT"); value != "" {
		capacity, err := strconv.Atoi(value)
		if err != nil {
			return errors.New("AMADEUS_MAX_CONCURRENT requires an integer")
		}
		execution.MaxConcurrent = capacity
	}
	if value := os.Getenv("AMADEUS_GIT_BIN"); value != "" {
		execution.GitBin = ResolveExecutable(cwd, value)
	}
	return nil
}

func applyRootOverride(execution *Execution, cwd, workDir string) {
	if workDir == "" {
		workDir = os.Getenv("AMADEUS_WORK_DIR")
	}
	if workDir != "" {
		execution.Roots = []string{ResolvePath(cwd, workDir)}
	}
}

func ResolvePath(dir, value string) string {
	if value == "" || filepath.IsAbs(value) {
		return value
	}
	return filepath.Join(dir, value)
}

func resolveDatabase(dir, value string) string {
	if value == ":memory:" {
		return value
	}
	return ResolvePath(dir, value)
}

func ResolveExecutable(dir, value string) string {
	if strings.ContainsAny(value, `/\`) {
		return ResolvePath(dir, value)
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
