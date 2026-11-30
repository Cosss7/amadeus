// Package testkit provides controlled agent backends for offline tests.
package testkit

import (
	"context"

	"github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter"
	backend "github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/driver"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/dsh"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/fake"
)

type Driver = backend.Driver
type Definition = backend.Definition
type Probe = backend.Probe
type Resumer = backend.Resumer
type Session = backend.Session
type Interrupter = backend.Interrupter
type ToolEnvironmentUpdater = backend.ToolEnvironmentUpdater

type FakeDriver = fake.Driver
type FakeSession = fake.Session
type Scripted = fake.Scripted
type DSHDriver = dsh.Driver
type DSHOptions = dsh.Options

func NewAdapter(ctx context.Context, drivers ...Driver) (*adapter.Adapter, error) {
	return adapter.NewWithDrivers(ctx, drivers...)
}

func NewFake() *FakeDriver {
	return fake.New()
}

func NewScripted() *Scripted {
	return fake.NewScripted()
}

func FailedOpen(cause error, info backend.SessionInfo, stop protocol.StopEvidence) *backend.OpenError {
	return backend.FailedOpen(cause, info, stop)
}
