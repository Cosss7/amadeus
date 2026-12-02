package adapter_test

import (
	"context"
	"errors"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/adapter"
	backend "github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/driver"
)

type stubDriver struct {
	definition backend.Definition
	probe      backend.Probe
	session    backend.Session
}

func (d *stubDriver) Definition() backend.Definition { return d.definition }
func (d *stubDriver) Probe(context.Context, p.SessionConfig) (backend.Probe, error) {
	return d.probe, nil
}
func (d *stubDriver) Create(context.Context, adapter.OpenOptions) (backend.Session, error) {
	return d.session, nil
}

type resumeDriver struct{ *stubDriver }

func (d resumeDriver) Resume(context.Context, p.SessionHandle, adapter.OpenOptions) (backend.Session, error) {
	return d.session, nil
}

type registrationDriver struct {
	*stubDriver
	models []adapter.Model
}

func (d *registrationDriver) DiscoverRegistration(context.Context) error {
	d.models = []adapter.Model{{ID: "native-model", ReasoningEfforts: []string{"high"}}}
	return nil
}

func (d *registrationDriver) RegistrationChoices() adapter.RegistrationChoices {
	return adapter.RegistrationChoices{Models: d.models}
}

func (d *registrationDriver) ValidateRegistration(model string, _ p.DriverOptions) error {
	if len(d.models) == 0 || d.models[0].ID != model {
		return errors.New("model was not discovered")
	}
	return nil
}

type stubSession struct {
	info    adapter.SessionInfo
	updates chan adapter.Update
	closed  bool
	stop    *p.StopEvidence
}

func (s *stubSession) Info() adapter.SessionInfo { return s.info }
func (*stubSession) Submit(context.Context, p.Input) (p.Receipt, error) {
	return p.Receipt{}, adapter.ErrUnsupported
}
func (s *stubSession) Updates() <-chan adapter.Update { return s.updates }
func (s *stubSession) Close(context.Context) (p.StopEvidence, error) {
	s.closed = true
	if s.stop != nil {
		return *s.stop, nil
	}
	return p.StopEvidence{Mode: p.InterruptProcess, ActivityStopped: true, Root: p.ExitNotApplicable, Workload: p.ExitNotApplicable}, nil
}

func stub() (*stubDriver, *stubSession, adapter.OpenOptions) {
	caps := p.Capabilities{Interrupt: p.InterruptNone}
	s := &stubSession{info: adapter.SessionInfo{SessionID: "s", InstanceID: "i", Capabilities: caps}, updates: make(chan adapter.Update)}
	d := &stubDriver{definition: backend.Definition{ID: "stub", Capabilities: caps}, probe: backend.Probe{Available: true, Capabilities: caps}, session: s}
	return d, s, adapter.OpenOptions{SessionID: "s", Config: p.SessionConfig{DriverID: "stub", Cwd: "/work"}}
}

func TestRegistrationRejectsUnsupportedDeclarations(t *testing.T) {
	var typedNil *stubDriver
	if _, err := adapter.NewWithDrivers(t.Context(), typedNil); err == nil {
		t.Fatal("registered typed nil")
	}
	d, _, _ := stub()
	d.definition.Capabilities.Resume = true
	if _, err := adapter.NewWithDrivers(t.Context(), d); err == nil {
		t.Fatal("registered resume without a resumer")
	}
	d.definition.Capabilities.Resume = false
	if _, err := adapter.NewWithDrivers(t.Context(), d); err != nil {
		t.Fatal(err)
	}
	if _, err := adapter.NewWithDrivers(t.Context(), d, d); err == nil {
		t.Fatal("registered duplicate driver")
	}
}

func TestRegistrationUsesTheStartupProbeAndDiscoveredChoices(t *testing.T) {
	available, _, _ := stub()
	missing, _, _ := stub()
	missing.definition.ID = "missing"
	missing.probe.Available, missing.probe.Diagnostic = false, "launcher was removed"
	agentAdapter, err := adapter.NewWithDrivers(t.Context(), &registrationDriver{stubDriver: available}, &registrationDriver{stubDriver: missing})
	if err != nil {
		t.Fatal(err)
	}
	options := agentAdapter.RegistrationOptions(adapter.WorkerRegistration)
	if len(options) != 2 || options[0].ID != "missing" || options[0].Available ||
		options[0].Reason != "launcher was removed" || len(options[0].Models) != 0 ||
		options[1].ID != "stub" || !options[1].Available || len(options[1].Models) != 1 ||
		options[1].Models[0].ID != "native-model" {
		t.Fatalf("unexpected registration options: %+v", options)
	}
	options[1].Models[0].ID = "caller-edited"
	if err := agentAdapter.ValidateRegistration("stub", adapter.WorkerRegistration, "native-model", p.DriverOptions{}); err != nil {
		t.Fatal("validation lost the discovered model", err)
	}
	if err := agentAdapter.ValidateRegistration("missing", adapter.WorkerRegistration, "native-model", p.DriverOptions{}); !errors.Is(err, adapter.ErrUnavailable) || err.Error() != options[0].Reason {
		t.Fatal("validation lost startup unavailability", err)
	}
	if err := agentAdapter.ValidateRegistration("stub", adapter.RouterRegistrationRole, "native-model", p.DriverOptions{}); !errors.Is(err, adapter.ErrUnsupported) {
		t.Fatal("driver accepted an unsupported role", err)
	}
}

func TestLiveCapabilitiesCannotWidenOrInventImplementations(t *testing.T) {
	for _, scenario := range []string{"probe widens", "session widens", "missing interrupt", "missing responder", "missing handle", "missing stream", "wrong session"} {
		t.Run(scenario, func(t *testing.T) {
			d, s, options := stub()
			var driver backend.Driver = d
			switch scenario {
			case "probe widens":
				d.probe.Capabilities.Respond = true
			case "session widens":
				s.info.Capabilities.Respond = true
			case "missing interrupt":
				d.definition.Capabilities.Interrupt = p.InterruptTurn
				d.probe.Capabilities.Interrupt = p.InterruptTurn
				s.info.Capabilities.Interrupt = p.InterruptTurn
			case "missing responder":
				d.definition.Capabilities.Respond = true
				d.probe.Capabilities.Respond = true
				s.info.Capabilities.Respond = true
			case "missing handle":
				d.definition.Capabilities.Resume = true
				d.probe.Capabilities.Resume = true
				s.info.Capabilities.Resume = true
				driver = resumeDriver{d}
			case "missing stream":
				s.updates = nil
			case "wrong session":
				s.info.SessionID = "another"
			}
			agentAdapter, err := adapter.NewWithDrivers(t.Context(), driver)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := agentAdapter.Open(context.Background(), options); err == nil {
				t.Fatal("opened invalid session")
			}
			if scenario != "probe widens" && !s.closed {
				t.Fatal("rejected session leaked its runtime")
			}
		})
	}
}

func TestResumeNeverFallsBackToAnotherNativeSession(t *testing.T) {
	d, s, options := stub()
	d.definition.Capabilities.Resume = true
	d.probe.Capabilities.Resume = true
	s.info.Capabilities.Resume = true
	s.info.Handle = &p.SessionHandle{DriverID: "stub", SessionID: "s", NativeID: "new-history"}
	agentAdapter, err := adapter.NewWithDrivers(t.Context(), resumeDriver{d})
	if err != nil {
		t.Fatal(err)
	}
	_, err = agentAdapter.Resume(context.Background(), p.SessionHandle{DriverID: "stub", SessionID: "s", NativeID: "original-history"}, options)
	if !errors.Is(err, adapter.ErrResumeRejected) || !s.closed {
		t.Fatalf("resume=%v, cleaned=%v", err, s.closed)
	}
}

func TestUnavailableAndUnsupportedAreExplicit(t *testing.T) {
	d, _, options := stub()
	empty, err := adapter.NewWithDrivers(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := empty.Open(context.Background(), options); !errors.Is(err, adapter.ErrUnavailable) {
		t.Fatal(err)
	}
	agentAdapter, err := adapter.NewWithDrivers(t.Context(), d)
	if err != nil {
		t.Fatal(err)
	}
	handle := p.SessionHandle{DriverID: "stub", SessionID: "s", NativeID: "native"}
	if _, err := agentAdapter.Resume(context.Background(), handle, options); !errors.Is(err, adapter.ErrUnsupported) {
		t.Fatal(err)
	}
	d.probe.Available = false
	if _, err := agentAdapter.Open(context.Background(), options); !errors.Is(err, adapter.ErrUnavailable) {
		t.Fatal(err)
	}
	if status, ok := agentAdapter.Status(options.Config.DriverID); !ok || !status.Available {
		t.Fatal("a per-run probe must not replace startup availability", status)
	}
}

func TestRejectedConstructorKeepsUnprovenCleanupEvenWithoutCloseError(t *testing.T) {
	d, s, options := stub()
	s.info.SessionID = "unrelated-session"
	s.info.InstanceID = "opened-instance"
	s.stop = &p.StopEvidence{Mode: p.InterruptProcess, Root: p.ExitLive, Workload: p.ExitUnproven}
	agentAdapter, err := adapter.NewWithDrivers(t.Context(), d)
	if err != nil {
		t.Fatal(err)
	}
	_, err = agentAdapter.Open(context.Background(), options)
	var opened *adapter.OpenError
	if !errors.Is(err, adapter.ErrUncertain) || !errors.As(err, &opened) || opened.Stop == nil || opened.Stop.ConfirmsStop() || opened.InstanceID != "opened-instance" || !s.closed {
		t.Fatal("constructor discarded missing stop evidence", opened, err)
	}
}
