package dsh

import (
	_ "embed"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

//go:embed router.cordis.patch.yml
var routerProfile []byte

//go:embed router-tool.mjs
var routerTool []byte

const routerProfileName = "amadeus-router"

type routerLaunch struct {
	home        string
	historyRoot string
	readyFile   string
}

func prepareRouterLaunch(home string, environment map[string]string) (_ routerLaunch, err error) {
	if environment["AMADEUS_THREAD_TOOL_ENDPOINT"] == "" || environment["AMADEUS_INVOCATION_FILE"] == "" {
		return routerLaunch{}, fmt.Errorf("Christina requires an activity-scoped Thread tool endpoint")
	}
	historyRoot := filepath.Join(home, routerProfileName, "sessions")
	if err := os.MkdirAll(historyRoot, 0700); err != nil {
		return routerLaunch{}, err
	}
	launchHome, err := createRouterHome("", home)
	if err != nil {
		return routerLaunch{}, err
	}
	return routerLaunch{home: launchHome, historyRoot: historyRoot, readyFile: filepath.Join(launchHome, "ready")}, nil
}

func createRouterHome(parent, home string) (_ string, err error) {
	launchHome, err := os.MkdirTemp(parent, "amadeus-router-dsh-")
	if err != nil {
		return "", err
	}
	defer func() {
		if err != nil {
			os.RemoveAll(launchHome)
		}
	}()
	// Retain dsh's authentication environment without loading the user's tool plugins.
	if data, err := os.ReadFile(filepath.Join(home, ".env")); err == nil {
		if err := os.WriteFile(filepath.Join(launchHome, ".env"), data, 0600); err != nil {
			return "", err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	profileDir := filepath.Join(launchHome, "profiles", routerProfileName)
	if err := os.MkdirAll(profileDir, 0700); err != nil {
		return "", err
	}
	files := []struct {
		name string
		data []byte
	}{
		{"package.json", []byte(`{"name":"amadeus-router","private":true,"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-sdk-minimal"]}}}`)},
		{"cordis.patch.yml", routerProfile},
		{"router-tool.mjs", routerTool},
	}
	for _, file := range files {
		if err := os.WriteFile(filepath.Join(profileDir, file.name), file.data, 0600); err != nil {
			return "", err
		}
	}
	return launchHome, nil
}
