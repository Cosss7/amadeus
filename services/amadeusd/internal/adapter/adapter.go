package adapter

import (
	"context"
	"errors"
	"fmt"
	"log"
	"maps"
	"reflect"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/Cosss7/amadeus/packages/protocol"
	backend "github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/driver"
)

// Adapter discovers and opens the engines configured at startup.
type Adapter struct {
	drivers map[string]configuredDriver
	ids     []string
}

type configuredDriver struct {
	backend.Driver
	definition backend.Definition
	status     protocol.EngineRegistration
}

// NewWithDrivers registers and probes a supplied set of backends.
func NewWithDrivers(ctx context.Context, drivers ...backend.Driver) (*Adapter, error) {
	adapter := &Adapter{drivers: make(map[string]configuredDriver, len(drivers))}
	for _, driver := range drivers {
		if nilValue(driver) {
			return nil, fmt.Errorf("driver is required")
		}
		definition := driver.Definition()
		if strings.TrimSpace(definition.ID) == "" {
			return nil, fmt.Errorf("engine id is required")
		}
		if _, exists := adapter.drivers[definition.ID]; exists {
			return nil, fmt.Errorf("engine %q is already registered", definition.ID)
		}
		if err := definition.Capabilities.Validate(); err != nil {
			return nil, err
		}
		if definition.Capabilities.Resume {
			if _, ok := driver.(backend.Resumer); !ok {
				return nil, fmt.Errorf("engine %q declares resume without an implementation", definition.ID)
			}
		}
		adapter.drivers[definition.ID] = configuredDriver{Driver: driver, definition: definition}
	}

	adapter.ids = slices.Sorted(maps.Keys(adapter.drivers))
	for _, id := range adapter.ids {
		driver := adapter.drivers[id]
		probe, err := driver.Probe(ctx, protocol.SessionConfig{EngineID: id, Cwd: "."})
		if err != nil {
			probe.Available = false
			probe.Diagnostic = err.Error()
			probe.Capabilities = driver.definition.Capabilities
		}
		if err := probe.Capabilities.Validate(); err != nil {
			return nil, fmt.Errorf("engine %q startup probe: %w", id, err)
		}
		driver.status = protocol.EngineRegistration{
			ID: id, Version: probe.Version, Capabilities: probe.Capabilities,
			Available: probe.Available, Diagnostic: probe.Diagnostic,
		}
		adapter.drivers[id] = driver
	}

	var discoveries sync.WaitGroup
	for _, id := range adapter.ids {
		driver := adapter.drivers[id]
		if discovery, ok := driver.Driver.(registrationDiscovery); ok && driver.status.Available {
			discoveries.Go(func() {
				if err := discovery.DiscoverRegistration(ctx); err != nil {
					log.Printf("read %s registration choices: %v", id, err)
				}
			})
		}
	}
	discoveries.Wait()
	return adapter, nil
}

func (a *Adapter) Status(id string) (protocol.EngineRegistration, bool) {
	driver, ok := a.drivers[id]
	return driver.status, ok
}

func (a *Adapter) Statuses() []protocol.EngineRegistration {
	statuses := make([]protocol.EngineRegistration, 0, len(a.ids))
	for _, id := range a.ids {
		statuses = append(statuses, a.drivers[id].status)
	}
	return statuses
}

func (a *Adapter) Open(ctx context.Context, options OpenOptions) (*AgentSession, error) {
	driver, caps, err := a.resolve(ctx, options)
	if err != nil {
		return nil, err
	}
	session, err := driver.Create(ctx, options)
	if err != nil {
		return nil, translateOpenError(err)
	}
	return checkedSession(session, options, caps, nil)
}

func (a *Adapter) Resume(ctx context.Context, handle protocol.SessionHandle, options OpenOptions) (*AgentSession, error) {
	if err := handle.Validate(); err != nil {
		return nil, BeforeOpen(err)
	}
	if handle.EngineID != options.Config.EngineID || handle.SessionID != options.SessionID {
		return nil, BeforeOpen(fmt.Errorf("%w: handle does not match requested session", ErrResumeRejected))
	}
	driver, caps, err := a.resolve(ctx, options)
	if err != nil {
		return nil, err
	}
	resumer, ok := driver.(backend.Resumer)
	if !ok || !caps.Resume {
		return nil, BeforeOpen(ErrUnsupported)
	}
	session, err := resumer.Resume(ctx, handle, options)
	if err != nil {
		return nil, translateOpenError(err)
	}
	return checkedSession(session, options, caps, &handle)
}

func (a *Adapter) resolve(ctx context.Context, options OpenOptions) (backend.Driver, protocol.Capabilities, error) {
	if err := ctx.Err(); err != nil {
		return nil, protocol.Capabilities{}, BeforeOpen(err)
	}
	if err := options.Validate(); err != nil {
		return nil, protocol.Capabilities{}, BeforeOpen(err)
	}
	driver, ok := a.drivers[options.Config.EngineID]
	if !ok {
		return nil, protocol.Capabilities{}, BeforeOpen(fmt.Errorf("%w: %s", ErrUnavailable, options.Config.EngineID))
	}
	probe, err := driver.Probe(ctx, options.Config)
	if err != nil {
		return nil, protocol.Capabilities{}, BeforeOpen(err)
	}
	if !probe.Available {
		return nil, protocol.Capabilities{}, BeforeOpen(fmt.Errorf("%w: %s", ErrUnavailable, probe.Diagnostic))
	}
	if err := probe.Capabilities.Validate(); err != nil {
		return nil, protocol.Capabilities{}, BeforeOpen(err)
	}
	if !probe.Capabilities.Narrows(driver.definition.Capabilities) {
		return nil, protocol.Capabilities{}, BeforeOpen(fmt.Errorf("probe widened declared capabilities"))
	}
	return driver.Driver, probe.Capabilities, nil
}

func checkedSession(session backend.Session, options OpenOptions, caps protocol.Capabilities, resumed *protocol.SessionHandle) (*AgentSession, error) {
	if nilValue(session) {
		return nil, errors.Join(ErrUncertain, fmt.Errorf("driver returned no session"))
	}
	err := validateSession(session, options, caps)
	if err == nil && resumed != nil {
		handle := session.Info().Handle
		if handle == nil || handle.NativeID != resumed.NativeID {
			err = fmt.Errorf("%w: driver replaced the native session", ErrResumeRejected)
		}
	}
	if err != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		stop, closeErr := session.Close(ctx)
		info := session.Info()
		if resumed != nil {
			info.Handle = resumed
		} else if info.Handle != nil && (info.Handle.Validate() != nil || info.Handle.SessionID != options.SessionID || info.Handle.EngineID != options.Config.EngineID) {
			info.Handle = nil
		}
		return nil, failedOpen(errors.Join(err, closeErr), info, stop)
	}
	return &AgentSession{native: session}, nil
}

func validateSession(session backend.Session, options OpenOptions, caps protocol.Capabilities) error {
	info := session.Info()
	if info.SessionID != options.SessionID || info.InstanceID == "" {
		return fmt.Errorf("driver returned invalid session identity")
	}
	if err := info.Capabilities.Validate(); err != nil {
		return err
	}
	if !info.Capabilities.Narrows(caps) {
		return fmt.Errorf("session widened available capabilities")
	}
	if info.Handle != nil {
		if err := info.Handle.Validate(); err != nil {
			return err
		}
		if info.Handle.SessionID != options.SessionID || info.Handle.EngineID != options.Config.EngineID {
			return fmt.Errorf("driver returned an unrelated native handle")
		}
	} else if info.Capabilities.Resume {
		return fmt.Errorf("resumable session has no native handle")
	}
	if info.Capabilities.Interrupt != protocol.InterruptNone {
		if _, ok := session.(backend.Interrupter); !ok {
			return fmt.Errorf("session declares interrupt without an implementation")
		}
	}
	if info.Capabilities.Respond {
		if _, ok := session.(backend.Responder); !ok {
			return fmt.Errorf("session declares respond without an implementation")
		}
	}
	if session.Updates() == nil {
		return fmt.Errorf("session has no update stream")
	}
	return nil
}

func nilValue(value any) bool {
	return value == nil || (reflect.ValueOf(value).Kind() == reflect.Pointer && reflect.ValueOf(value).IsNil())
}
