package dsh

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/Cosss7/amadeus/packages/startup"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
)

type Options struct {
	Command     []string                       `json:"command"`
	EntryScript string                         `json:"entryScript,omitempty"`
	Profile     string                         `json:"profile"`
	Provider    string                         `json:"provider"`
	Model       string                         `json:"model"`
	Home        string                         `json:"home"`
	Models      map[string]map[string][]string `json:"models,omitempty"`
}

// ResolveOptions applies defaults, file-relative paths and environment overrides.
func ResolveOptions(raw json.RawMessage, source startup.EngineSource) (json.RawMessage, error) {
	options := defaultOptions()
	// EntryScript is derived from the launch command, then carried to the daemon.
	input := struct {
		*Options
		EntryScript json.RawMessage `json:"entryScript"`
	}{Options: &options}
	if err := startup.DecodeEngine(raw, &input); err != nil {
		return nil, err
	}
	if input.EntryScript != nil {
		return nil, errors.New("entryScript is derived from command and cannot be set in configuration")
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
	return json.Marshal(options)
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

// New constructs a driver using options already resolved by the launcher.
func New(raw json.RawMessage) (engine.Driver, error) {
	options := defaultOptions()
	if err := startup.DecodeEngine(raw, &options); err != nil {
		return nil, err
	}
	if err := options.validate(); err != nil {
		return nil, err
	}
	return &Driver{Options: options}, nil
}

func defaultOptions() Options {
	options := Options{Profile: "sdk-minimal", Provider: "deepseek-official", Model: "deepseek-flash"}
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
		{"AMADEUS_DSH_MODEL", &o.Model},
	} {
		if value := os.Getenv(entry.name); value != "" {
			*entry.target = value
		}
	}
	if value := os.Getenv("AMADEUS_DSH_BIN"); value != "" {
		launcher := source.NodeExecutable
		if launcher == "" {
			launcher = "node"
			if binary, err := exec.LookPath(launcher); err == nil {
				launcher = binary
			}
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
	for profile, models := range o.Models {
		if invalidCatalogValue(profile) {
			return errors.New("models requires a profile name")
		}
		for model, efforts := range models {
			if invalidCatalogValue(model) {
				return errors.New("models requires a model ID")
			}
			seen := make(map[string]bool, len(efforts))
			for _, effort := range efforts {
				if invalidCatalogValue(effort) || seen[effort] {
					return errors.New("models requires distinct, nonempty reasoning efforts per model")
				}
				seen[effort] = true
			}
		}
	}
	return nil
}

func invalidCatalogValue(value string) bool {
	return value == "" || value != strings.TrimSpace(value)
}
