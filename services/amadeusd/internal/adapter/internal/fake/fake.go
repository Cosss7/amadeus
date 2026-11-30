// Package fake provides a controlled, in-memory engine for offline contract tests.
package fake

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/Cosss7/amadeus/packages/protocol"
	backend "github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/driver"
)

var capabilities = protocol.Capabilities{Resume: true, Interrupt: protocol.InterruptTurn}

type historyEntry struct {
	text  string
	input bool
}

type history struct {
	sessionID string
	cwd       string
	entries   []historyEntry
}

// History survives Session.Close, but deliberately not the lifetime of Driver.
type Driver struct {
	mu        sync.Mutex
	identity  string
	nextID    uint64
	histories map[string]*history
	live      map[string]bool
}

func New() *Driver {
	return &Driver{identity: rand.Text(), histories: make(map[string]*history), live: make(map[string]bool)}
}

func (*Driver) Definition() backend.Definition {
	return backend.Definition{ID: "fake", Capabilities: capabilities}
}

func (*Driver) RegistrationChoices() backend.RegistrationChoices {
	return backend.RegistrationChoices{}
}

func (*Driver) ValidateRegistration(_ string, options protocol.EngineOptions) error {
	if options != (protocol.EngineOptions{}) {
		return errors.New("fake 不支持额外引擎选项")
	}
	return nil
}

func (d *Driver) RouterRegistrationChoices() backend.RegistrationChoices {
	return d.RegistrationChoices()
}

func (d *Driver) ValidateRouterRegistration(model string, options protocol.EngineOptions) error {
	return d.ValidateRegistration(model, options)
}

func (*Driver) Probe(ctx context.Context, _ protocol.SessionConfig) (backend.Probe, error) {
	if err := ctx.Err(); err != nil {
		return backend.Probe{}, err
	}
	return backend.Probe{Available: true, Version: "fake-v1", Capabilities: capabilities}, nil
}

func (d *Driver) Create(ctx context.Context, options backend.OpenOptions) (backend.Session, error) {
	if err := ctx.Err(); err != nil {
		return nil, backend.BeforeOpen(err)
	}
	if err := options.Validate(); err != nil {
		return nil, backend.BeforeOpen(err)
	}
	if options.Config.EngineID != "fake" {
		return nil, backend.BeforeOpen(backend.ErrUnavailable)
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.live[options.SessionID] {
		return nil, backend.ErrConflict
	}
	d.nextID++
	nativeID := fmt.Sprintf("fake-native-%s-%d", d.identity, d.nextID)
	d.histories[nativeID] = &history{sessionID: options.SessionID, cwd: options.Config.Cwd}
	return d.openLocked(options, nativeID), nil
}

func (d *Driver) Resume(ctx context.Context, handle protocol.SessionHandle, options backend.OpenOptions) (backend.Session, error) {
	if err := ctx.Err(); err != nil {
		return nil, backend.BeforeOpen(err)
	}
	if err := handle.Validate(); err != nil {
		return nil, backend.BeforeOpen(err)
	}
	if err := options.Validate(); err != nil {
		return nil, backend.BeforeOpen(err)
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	stored := d.histories[handle.NativeID]
	if options.Config.EngineID != "fake" || handle.EngineID != "fake" || handle.SessionID != options.SessionID || stored == nil ||
		stored.sessionID != options.SessionID || stored.cwd != options.Config.Cwd {
		return nil, backend.BeforeOpen(backend.ErrResumeRejected)
	}
	if d.live[options.SessionID] {
		return nil, backend.ErrConflict
	}
	return d.openLocked(options, handle.NativeID), nil
}

func (d *Driver) openLocked(options backend.OpenOptions, nativeID string) *Session {
	d.nextID++
	d.live[options.SessionID] = true
	return &Session{
		driver: d,
		info: backend.SessionInfo{
			SessionID: options.SessionID, InstanceID: fmt.Sprintf("fake-instance-%s-%d", d.identity, d.nextID),
			Capabilities: capabilities,
			Handle:       &protocol.SessionHandle{EngineID: "fake", SessionID: options.SessionID, NativeID: nativeID},
		},
		updates: make(chan backend.Update, 64), commands: make(map[string]command),
		activities: make(map[string]bool), done: make(chan struct{}),
	}
}

func (d *Driver) History(nativeID string) []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	if stored := d.histories[nativeID]; stored != nil {
		entries := make([]string, 0, len(stored.entries))
		for _, entry := range stored.entries {
			entries = append(entries, entry.text)
		}
		return entries
	}
	return nil
}

func (d *Driver) record(nativeID, text string, input bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.histories[nativeID].entries = append(d.histories[nativeID].entries, historyEntry{text: text, input: input})
}

func (d *Driver) inputCount(nativeID string) int {
	d.mu.Lock()
	defer d.mu.Unlock()
	count := 0
	if stored := d.histories[nativeID]; stored != nil {
		for _, entry := range stored.entries {
			if entry.input {
				count++
			}
		}
	}
	return count
}

type command struct {
	input   protocol.Input
	receipt protocol.Receipt
}

type Session struct {
	mu          sync.Mutex
	driver      *Driver
	info        backend.SessionInfo
	updates     chan backend.Update
	commands    map[string]command
	activities  map[string]bool
	active      *protocol.Input
	seq         uint64
	closed      bool
	opened      bool
	done        chan struct{}
	helperExits map[string]bool
}

func (s *Session) Info() backend.SessionInfo {
	info := s.info
	handle := *info.Handle
	info.Handle = &handle
	return info
}

func (s *Session) Updates() <-chan backend.Update { return s.updates }

func (s *Session) Submit(ctx context.Context, input protocol.Input) (protocol.Receipt, error) {
	if err := ctx.Err(); err != nil {
		return protocol.Receipt{}, backend.BeforeSubmit(err)
	}
	if err := input.Validate(); err != nil {
		return protocol.Receipt{}, backend.BeforeSubmit(err)
	}
	if input.Execution.SessionID != s.info.SessionID || input.InstanceID != s.info.InstanceID {
		return protocol.Receipt{}, backend.BeforeSubmit(backend.ErrConflict)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return protocol.Receipt{}, backend.BeforeSubmit(backend.ErrClosed)
	}
	if prior, exists := s.commands[input.CommandID]; exists {
		if prior.input != input {
			return protocol.Receipt{}, backend.BeforeSubmit(backend.ErrConflict)
		}
		return prior.receipt, nil
	}
	if s.activities[input.Execution.ActivityID] {
		return protocol.Receipt{}, backend.BeforeSubmit(backend.ErrConflict)
	}
	receipt := protocol.Receipt{CommandID: input.CommandID, Execution: input.Execution,
		InstanceID: s.info.InstanceID, Admission: protocol.Accepted}
	if s.active != nil {
		receipt.Admission = protocol.Rejected
		receipt.Phase = protocol.PhaseSubmit
		receipt.Failure = &protocol.Failure{Code: "busy", Message: "another activity is running"}
	} else {
		needed := 1
		if !s.opened {
			needed++
		}
		if cap(s.updates)-len(s.updates) < needed {
			return protocol.Receipt{}, backend.BeforeSubmit(fmt.Errorf("fake update stream must be drained"))
		}
		s.active = &input
		s.activities[input.Execution.ActivityID] = true
		s.driver.record(s.info.Handle.NativeID, input.Text, true)
		if !s.opened {
			s.opened = true
			s.seq++
			s.updates <- backend.Update{Event: &protocol.Event{Execution: input.Execution, InstanceID: s.info.InstanceID, CommandID: input.CommandID, Seq: s.seq, OccurredAt: time.Now().UTC(), Kind: protocol.SessionOpened, Handle: s.Info().Handle}}
		}
		s.seq++
		s.updates <- backend.Update{Event: &protocol.Event{
			Execution: input.Execution, InstanceID: s.info.InstanceID, CommandID: input.CommandID,
			Seq: s.seq, OccurredAt: time.Now().UTC(), Kind: protocol.ActivityStarted,
		}}
	}
	s.commands[input.CommandID] = command{input: input, receipt: receipt}
	return receipt, nil
}

// Complete is controlled by the test, never by a model, timer, or background loop.
func (s *Session) Complete(activityID, output string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return backend.ErrClosed
	}
	if s.active == nil || s.active.Execution.ActivityID != activityID {
		return backend.ErrStaleActivity
	}
	if err := s.finishLocked(protocol.Completed, output, nil, nil); err != nil {
		return err
	}
	s.driver.record(s.info.Handle.NativeID, output, false)
	return nil
}

func (s *Session) Fail(activityID string, failure protocol.Failure) error {
	if err := failure.Validate(); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return backend.ErrClosed
	}
	if s.active == nil || s.active.Execution.ActivityID != activityID {
		return backend.ErrStaleActivity
	}
	return s.finishLocked(protocol.Failed, "", &failure, nil)
}

func (s *Session) Interrupt(ctx context.Context, activityID string) (protocol.StopEvidence, error) {
	if err := ctx.Err(); err != nil {
		return protocol.StopEvidence{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return protocol.StopEvidence{}, backend.ErrClosed
	}
	stop := protocol.StopEvidence{Mode: protocol.InterruptTurn, ActivityStopped: true,
		SessionUsable: true, Root: protocol.ExitNotApplicable, Workload: protocol.ExitNotApplicable}
	if s.helperExits[activityID] {
		stop.Workload = protocol.ExitExited
	}
	if s.active == nil || s.active.Execution.ActivityID != activityID {
		if s.activities[activityID] {
			return stop, nil
		}
		return protocol.StopEvidence{}, backend.ErrStaleActivity
	}
	stop.Requested = true
	if err := s.finishLocked(protocol.Cancelled, "", nil, &stop); err != nil {
		return protocol.StopEvidence{}, err
	}
	return stop, nil
}

func (s *Session) Close(ctx context.Context) (protocol.StopEvidence, error) {
	if err := ctx.Err(); err != nil {
		return protocol.StopEvidence{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	stop := protocol.StopEvidence{Mode: protocol.InterruptProcess, ActivityStopped: true,
		Root: protocol.ExitNotApplicable, Workload: protocol.ExitNotApplicable}
	if len(s.helperExits) > 0 {
		stop.Workload = protocol.ExitExited
	}
	if s.closed {
		return stop, nil
	}
	if s.active != nil {
		stop.Requested = true
		if err := s.finishLocked(protocol.Cancelled, "", nil, &stop); err != nil {
			return protocol.StopEvidence{}, err
		}
	}
	s.closed = true
	close(s.done)
	close(s.updates)
	s.driver.mu.Lock()
	delete(s.driver.live, s.info.SessionID)
	s.driver.mu.Unlock()
	return stop, nil
}

func (s *Session) finishLocked(state protocol.TerminalState, output string, failure *protocol.Failure, stop *protocol.StopEvidence) error {
	if len(s.updates) == cap(s.updates) {
		return fmt.Errorf("fake update stream must be drained")
	}
	s.seq++
	result := &protocol.Result{
		Execution: s.active.Execution, InstanceID: s.info.InstanceID, CommandID: s.active.CommandID,
		Seq: s.seq, OccurredAt: time.Now().UTC(), State: state, Output: output, Failure: failure, Stop: stop,
		Handle: s.Info().Handle,
	}
	s.updates <- backend.Update{Result: result}
	s.active = nil
	return nil
}

var _ backend.Driver = (*Driver)(nil)
var _ backend.Resumer = (*Driver)(nil)
var _ backend.Session = (*Session)(nil)
var _ backend.Interrupter = (*Session)(nil)
