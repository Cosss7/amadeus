//go:build windows

package workspace

import (
	"errors"
	"os"
	"syscall"
)

func publishCloneDirectory(stage, destination string) error {
	// Windows cannot rename over a directory. RemoveDirectory refuses to
	// remove a regular file that appeared after the emptiness check.
	path, err := syscall.UTF16PtrFromString(destination)
	if err != nil {
		return err
	}
	if err := syscall.RemoveDirectory(path); err != nil && !errors.Is(err, syscall.ERROR_FILE_NOT_FOUND) {
		return err
	}
	return os.Rename(stage, destination)
}
