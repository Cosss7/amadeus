// Package codex adapts the local Codex App Server to Amadeus execution.
package codex

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	backend "github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/driver"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/process"
)

type Driver struct {
	options      Options
	registration backend.RegistrationChoices
}

var capabilities = p.Capabilities{Resume: true, Interrupt: p.InterruptProcess}

const rpcTimeout = 30 * time.Second

func (*Driver) Definition() backend.Definition {
	return backend.Definition{ID: "codex", Capabilities: capabilities}
}

func (d *Driver) Probe(ctx context.Context, config p.SessionConfig) (backend.Probe, error) {
	if err := ctx.Err(); err != nil {
		return backend.Probe{}, err
	}
	probe := backend.Probe{Capabilities: capabilities, Version: "app-server"}
	switch {
	case len(d.options.Command) == 0:
		probe.Diagnostic = "Codex command is not configured and no default executable was discovered"
	case config.SystemPrompt != "":
		probe.Diagnostic = "Codex does not accept a custom system prompt"
	default:
		if err := validateSessionOptions(config.Options); err != nil {
			probe.Diagnostic = err.Error()
		} else if _, err := exec.LookPath(d.options.Command[0]); err != nil {
			probe.Diagnostic = err.Error()
		} else {
			probe.Available = true
		}
	}
	return probe, nil
}

func (d *Driver) Create(ctx context.Context, options backend.OpenOptions) (backend.Session, error) {
	return d.open(ctx, options, nil)
}

func (d *Driver) Resume(ctx context.Context, handle p.SessionHandle, options backend.OpenOptions) (backend.Session, error) {
	return d.open(ctx, options, &handle)
}

func (d *Driver) open(ctx context.Context, options backend.OpenOptions, resume *p.SessionHandle) (backend.Session, error) {
	if err := options.Validate(); err != nil {
		return nil, backend.BeforeOpen(err)
	}
	probe, err := d.Probe(ctx, options.Config)
	if err != nil {
		return nil, backend.BeforeOpen(err)
	}
	if !probe.Available {
		return nil, backend.BeforeOpen(fmt.Errorf("%w: %s", backend.ErrUnavailable, probe.Diagnostic))
	}
	cwd, err := filepath.Abs(options.Config.Cwd)
	if err != nil {
		return nil, backend.BeforeOpen(err)
	}
	binding := p.SessionBinding{Cwd: cwd, Home: d.options.Home, Role: options.Config.Role}
	if resume != nil && (resume.EngineID != d.Definition().ID || resume.SessionID != options.SessionID ||
		resume.NativeID == "" || resume.Binding != binding) {
		return nil, backend.BeforeOpen(fmt.Errorf("%w: Codex thread identity, role, working directory or home changed", backend.ErrResumeRejected))
	}
	environment := options.ToolEnvironment
	var router *routerTools
	if options.Config.Role == "router" {
		if options.CallThreadTool == nil {
			return nil, backend.BeforeOpen(errors.New("Codex Router requires an activity-scoped Thread tool caller"))
		}
		environment = nil
		router = &routerTools{invoke: options.CallThreadTool}
	}
	cmd := d.command(cwd, environment)
	info := backend.SessionInfo{SessionID: options.SessionID, InstanceID: rand.Text(), Handle: resume, Capabilities: capabilities}
	app, err := launch(cmd, info)
	if err != nil {
		return nil, err
	}
	if router != nil {
		router.ctx, router.cancel = context.WithCancel(context.Background())
	}
	s := &session{
		info: info, scope: app.scope, cwd: cwd, model: options.Config.Model, effort: string(options.Config.Options.ReasoningEffort),
		networkAccess: bool(d.options.NetworkAccess), router: router, updates: make(chan backend.Update, 8),
		interrupted: make(chan struct{}), stopping: make(chan struct{}, 1),
	}
	s.rpc = newRPC(app.stdin, app.stdout, app.stderr, s.notify, s.handleToolCall)
	go s.watch()
	call, cancel := context.WithTimeout(ctx, rpcTimeout)
	defer cancel()
	if err := s.openThread(call, environment, resume, binding); err != nil {
		cleanup, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		stop, closeErr := s.Close(cleanup)
		return nil, backend.FailedOpenSession(errors.Join(err, closeErr), s, stop)
	}
	return s, nil
}

func (d *Driver) command(cwd string, environment map[string]string) *exec.Cmd {
	cmd := exec.Command(d.options.Command[0], d.options.Command[1:]...)
	cmd.Dir = cwd
	cmd.Env = cmd.Environ()
	for key, value := range environment {
		cmd.Env = append(cmd.Env, key+"="+value)
	}
	if d.options.Home != "" {
		cmd.Env = append(cmd.Env, "CODEX_HOME="+d.options.Home)
	}
	return cmd
}

type appProcess struct {
	scope                 *process.Scope
	stdin, stdout, stderr *os.File
}

func launch(cmd *exec.Cmd, info backend.SessionInfo) (appProcess, error) {
	stdinRead, stdin, err := os.Pipe()
	if err != nil {
		return appProcess{}, backend.BeforeOpen(err)
	}
	defer stdinRead.Close()
	stdout, stdoutWrite, err := os.Pipe()
	if err != nil {
		stdin.Close()
		return appProcess{}, backend.BeforeOpen(err)
	}
	defer stdoutWrite.Close()
	stderr, stderrWrite, err := os.Pipe()
	if err != nil {
		stdin.Close()
		stdout.Close()
		return appProcess{}, backend.BeforeOpen(err)
	}
	defer stderrWrite.Close()
	cmd.Stdin, cmd.Stdout, cmd.Stderr = stdinRead, stdoutWrite, stderrWrite
	scope, err := process.Start(cmd)
	if err == nil {
		return appProcess{scope: scope, stdin: stdin, stdout: stdout, stderr: stderr}, nil
	}
	stdin.Close()
	stdout.Close()
	stderr.Close()
	cause := fmt.Errorf("start Codex App Server: %w", err)
	var start *process.StartError
	if errors.As(err, &start) {
		if start.BeforeStart {
			cause = backend.BeforeOpen(cause)
		} else if start.Stop != nil {
			cause = backend.FailedOpen(cause, info, *start.Stop)
		}
	}
	return appProcess{}, cause
}

var _ backend.Driver = (*Driver)(nil)
var _ backend.Resumer = (*Driver)(nil)
