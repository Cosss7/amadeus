package dsh

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode"

	"gopkg.in/yaml.v3"
)

const (
	ProfileOption        = "profile"
	defaultWorkerProfile = "sdk"
	retiredWorkerProfile = "sdk-minimal"
)

func ParseProfile(raw json.RawMessage) (string, error) {
	var name string
	if json.Unmarshal(raw, &name) != nil || !validProfile(name) {
		return "", errors.New("profile 必须是有效的 dsh SDK profile 名称")
	}
	return name, nil
}

// validProfile accepts profile names already stored with a Worker dispatch.
func validProfile(name string) bool {
	if name == "" || name != strings.TrimSpace(name) || strings.ContainsAny(name, `/\`) || strings.IndexFunc(name, unicode.IsControl) >= 0 {
		return false
	}
	switch strings.ToLower(name) {
	case ".", "..", "node_modules", "web", "desktop", "headless", "acp":
		return false
	}
	return true
}

func selectableProfile(name string) bool {
	return validProfile(name) && !strings.EqualFold(name, retiredWorkerProfile)
}

// Profiles discovers SDK profile declarations without booting or initializing dsh.
func (o Options) Profiles() []string {
	profiles := []string{defaultWorkerProfile}
	if selectableProfile(o.Profile) && !slices.Contains(profiles, o.Profile) {
		profiles = append(profiles, o.Profile)
	}
	if o.Home == "" {
		return profiles
	}
	root := filepath.Join(o.Home, "profiles")
	entries, _ := os.ReadDir(root)
	for _, entry := range entries {
		name := entry.Name()
		if !selectableProfile(name) || slices.Contains(profiles, name) {
			continue
		}
		if (entry.IsDir() || entry.Type()&os.ModeSymlink != 0) && declaresSDK(filepath.Join(root, name)) {
			profiles = append(profiles, name)
		}
	}
	return profiles
}

func declaresSDK(dir string) bool {
	var manifest struct {
		Dsh struct {
			Profile struct {
				Bundles []string `json:"bundles"`
			} `json:"profile"`
		} `json:"dsh"`
	}
	data, err := os.ReadFile(filepath.Join(dir, "package.json"))
	if err != nil || json.Unmarshal(data, &manifest) != nil {
		return false
	}
	if slices.ContainsFunc(manifest.Dsh.Profile.Bundles, func(bundle string) bool {
		return bundle == "@deepseek-ai/dsh-sdk-app" || bundle == "@deepseek-ai/dsh-sdk-minimal"
	}) {
		return true
	}
	if slices.ContainsFunc(manifest.Dsh.Profile.Bundles, func(bundle string) bool {
		return bundle == "@deepseek-ai/dsh-web-app" || bundle == "@deepseek-ai/dsh-headless" || bundle == "@deepseek-ai/dsh-acp-app"
	}) {
		return false
	}
	var patches []struct {
		Insert []struct {
			Name     string    `yaml:"name"`
			Disabled yaml.Node `yaml:"disabled"`
		} `yaml:"insert"`
	}
	data, err = os.ReadFile(filepath.Join(dir, "cordis.patch.yml"))
	if err != nil || yaml.Unmarshal(data, &patches) != nil {
		return false
	}
	for _, patch := range patches {
		for _, row := range patch.Insert {
			if row.Name == "@deepseek-ai/dsh-sdk-jsonrpc-server" && (row.Disabled.Kind == 0 || (row.Disabled.Tag == "!!bool" && row.Disabled.Value == "false")) {
				return true
			}
		}
	}
	return false
}
