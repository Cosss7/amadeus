//go:build !windows

package workspace

import "os"

func publishCloneDirectory(stage, destination string) error {
	// Renaming a directory over a file or a nonempty directory fails.
	return os.Rename(stage, destination)
}
