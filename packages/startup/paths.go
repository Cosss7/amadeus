// Package startup shares deployment settings and path resolution helpers.
package startup

import (
	"path/filepath"
	"strings"
)

// EngineSource records the bases for resolving file and process overrides.
type EngineSource struct {
	WorkingDir       string
	FileDir          string
	DisableDiscovery bool
}

func ResolvePath(dir, value string) string {
	if value == "" || filepath.IsAbs(value) {
		return value
	}
	return filepath.Join(dir, value)
}

func ResolveExecutable(dir, value string) string {
	if strings.ContainsAny(value, `/\`) {
		return ResolvePath(dir, value)
	}
	return value
}
