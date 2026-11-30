// Package adapter provides access to the agent backends configured for amadeusd.
package adapter

import backend "github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/driver"

type LaunchContext = backend.LaunchContext
type OpenOptions = backend.OpenOptions
type SessionInfo = backend.SessionInfo
type Update = backend.Update
type UnsubmittedError = backend.UnsubmittedError

var (
	ErrUnsupported    = backend.ErrUnsupported
	ErrUnavailable    = backend.ErrUnavailable
	ErrResumeRejected = backend.ErrResumeRejected
	ErrClosed         = backend.ErrClosed
	ErrConflict       = backend.ErrConflict
	ErrStaleActivity  = backend.ErrStaleActivity
	ErrUncertain      = backend.ErrUncertain
)
