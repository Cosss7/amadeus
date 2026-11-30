package main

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

	"github.com/Cosss7/amadeus/packages/startup"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/codex"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/dsh"
	"gopkg.in/yaml.v3"
)

const defaultConfigFile = ".amadeus/config.yaml"

type localConfig struct {
	Addr         string               `yaml:"addr"`
	Database     string               `yaml:"database"`
	Execution    executionConfig      `yaml:"execution"`
	Engines      engineConfigs        `yaml:"engines"`
	EngineSource startup.EngineSource `yaml:"-"`
}

type engineConfigs struct {
	Codex codex.Options `yaml:"codex"`
	DSH   dsh.Config    `yaml:"dsh"`
}

type executionConfig struct {
	MaxConcurrent int      `yaml:"maxConcurrent"`
	Roots         []string `yaml:"roots"`
	GitBin        string   `yaml:"gitBin"`
}

// loadConfig reads the deployment file. An empty filename selects the optional
// defaultConfigFile in the invocation directory.
func loadConfig(file string) (localConfig, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return localConfig{}, err
	}
	config := defaults(cwd)
	filename := file
	if filename == "" {
		filename = defaultConfigFile
	}
	filename = startup.ResolvePath(cwd, filename)
	config.EngineSource = startup.EngineSource{
		WorkingDir:       cwd,
		FileDir:          filepath.Dir(filename),
		DisableDiscovery: os.Getenv("AMADEUS_DISABLE_ENGINE_DISCOVERY") == "1",
	}
	data, err := os.ReadFile(filename)
	if err == nil {
		if err := decodeConfig(data, &config); err != nil {
			return localConfig{}, fmt.Errorf("deployment configuration %q: %w", filename, err)
		}
		config.resolveFilePaths(filepath.Dir(filename))
	} else if file != "" || !errors.Is(err, os.ErrNotExist) {
		return localConfig{}, fmt.Errorf("read deployment configuration: %w", err)
	}
	if value := os.Getenv("AMADEUS_ADDR"); value != "" {
		config.Addr = value
	}
	if value := os.Getenv("AMADEUS_DB"); value != "" {
		config.Database = resolveDatabase(cwd, value)
	}
	if err := applyExecutionEnvironment(&config.Execution, cwd); err != nil {
		return localConfig{}, err
	}
	if config.Execution.GitBin == "" {
		config.Execution.GitBin = defaultGit()
	}
	return config, config.validate()
}

func defaults(cwd string) localConfig {
	home, _ := os.UserHomeDir()
	roots := []string{cwd}
	if home != "" && home != cwd {
		roots = append(roots, home)
	}
	return localConfig{
		Addr:     "127.0.0.1:7801",
		Database: filepath.Join(cwd, ".amadeus", "projects.db"),
		Execution: executionConfig{
			MaxConcurrent: 4,
			Roots:         roots,
		},
	}
}

func decodeConfig(data []byte, config *localConfig) error {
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

func (config *localConfig) resolveFilePaths(dir string) {
	config.Database = resolveDatabase(dir, config.Database)
	execution := &config.Execution
	for i, root := range execution.Roots {
		execution.Roots[i] = startup.ResolvePath(dir, root)
	}
	execution.GitBin = startup.ResolveExecutable(dir, execution.GitBin)
}

func applyExecutionEnvironment(execution *executionConfig, cwd string) error {
	if value := os.Getenv("AMADEUS_MAX_CONCURRENT"); value != "" {
		capacity, err := strconv.Atoi(value)
		if err != nil {
			return errors.New("AMADEUS_MAX_CONCURRENT requires an integer")
		}
		execution.MaxConcurrent = capacity
	}
	if value := os.Getenv("AMADEUS_GIT_BIN"); value != "" {
		execution.GitBin = startup.ResolveExecutable(cwd, value)
	}
	if workDir := os.Getenv("AMADEUS_WORK_DIR"); workDir != "" {
		execution.Roots = []string{startup.ResolvePath(cwd, workDir)}
	}
	return nil
}

func resolveDatabase(dir, value string) string {
	if value == ":memory:" {
		return value
	}
	return startup.ResolvePath(dir, value)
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

func (config localConfig) validate() error {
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

func (execution executionConfig) validate() error {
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
