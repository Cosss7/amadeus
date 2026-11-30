package dsh

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"github.com/Cosss7/amadeus/packages/startup"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter"
)

type Config struct {
	Command  startup.Command `yaml:"command"`
	Profile  *string         `yaml:"profile"`
	Provider string          `yaml:"provider"`
	Home     *string         `yaml:"home"`
}

type Options struct {
	Command     []string
	EntryScript string
	Profile     string
	Provider    string
	Home        string
}

// New applies deployment settings and constructs the driver.
func New(config Config, source startup.EngineSource) (adapter.Driver, error) {
	options := defaultOptions()
	options.Command = slices.Clone(config.Command)
	options.Provider = config.Provider
	if config.Profile != nil {
		options.Profile = *config.Profile
	}
	if config.Home != nil {
		options.Home = *config.Home
	}
	options.resolveFilePaths(source.FileDir)
	options.applyEnvironment(source)
	if len(options.Command) == 0 && !source.DisableDiscovery {
		if executable := discoverExecutable(); executable != "" {
			options.Command = []string{executable}
		}
	}
	if err := options.validate(); err != nil {
		return nil, err
	}
	return &Driver{Options: options}, nil
}

func discoverExecutable() string {
	if runtime.GOOS != "windows" {
		executable, err := exec.LookPath("dsh")
		if err != nil {
			return ""
		}
		return executable
	}
	// LookPath on Windows can append PATHEXT entries even to a name
	// ending in .exe. Check the exact name in each PATH directory.
	for _, directory := range filepath.SplitList(os.Getenv("PATH")) {
		if !filepath.IsAbs(directory) {
			continue
		}
		candidate := filepath.Join(directory, "dsh.exe")
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return candidate
		}
	}
	return ""
}

const officialProvider = "deepseek-official"

func defaultOptions() Options {
	options := Options{Profile: defaultWorkerProfile}
	if home, _ := os.UserHomeDir(); home != "" {
		options.Home = filepath.Join(home, ".dsh")
	}
	return options
}

func (o *Options) resolveFilePaths(dir string) {
	o.Home = startup.ResolvePath(dir, o.Home)
	if len(o.Command) == 0 {
		return
	}
	o.Command[0] = startup.ResolveExecutable(dir, o.Command[0])
	if len(o.Command) > 1 && o.Command[1] != "" && !strings.HasPrefix(o.Command[1], "-") {
		switch strings.ToLower(filepath.Base(o.Command[0])) {
		case "node", "node.exe", "nodejs":
			o.Command[1] = startup.ResolvePath(dir, o.Command[1])
			o.EntryScript = o.Command[1]
		}
	}
}

func (o *Options) applyEnvironment(source startup.EngineSource) {
	for _, entry := range []struct {
		name   string
		target *string
	}{
		{"AMADEUS_DSH_PROFILE", &o.Profile},
		{"AMADEUS_DSH_PROVIDER", &o.Provider},
	} {
		if value := os.Getenv(entry.name); value != "" {
			*entry.target = value
		}
	}
	if value := os.Getenv("AMADEUS_DSH_BIN"); value != "" {
		launcher := "node"
		if binary, err := exec.LookPath(launcher); err == nil {
			launcher = binary
		}
		o.EntryScript = startup.ResolvePath(source.WorkingDir, value)
		o.Command = []string{startup.ResolveExecutable(source.WorkingDir, launcher), o.EntryScript}
	}
	home := os.Getenv("AMADEUS_DSH_HOME")
	if home == "" {
		home = os.Getenv("DSH_HOME")
	}
	if home != "" {
		o.Home = startup.ResolvePath(source.WorkingDir, home)
	}
}

func (o Options) validate() error {
	if strings.EqualFold(strings.TrimSpace(o.Profile), retiredWorkerProfile) {
		return errors.New("dsh profile sdk-minimal is no longer offered for new Workers; use sdk or a custom SDK profile")
	}
	if len(o.Command) > 0 {
		if strings.TrimSpace(o.Command[0]) == "" {
			return errors.New("command requires a launch program as its first entry")
		}
		if o.Home == "" {
			return errors.New("home requires a directory when the system user home cannot be determined")
		}
	}
	if o.EntryScript != "" && (len(o.Command) < 2 || o.Command[1] != o.EntryScript) {
		return errors.New("entryScript must match the launch command")
	}
	return nil
}
