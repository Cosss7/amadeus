//go:build !windows

package process

func CheckExecutionIdentity() error { return nil }
