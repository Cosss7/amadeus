// Package runtime owns execution only: admission, sessions and durable facts.
package runtime

import (
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/workspace"
)

func newID() string { return rand.Text() }

type Config struct {
	NodeID        string                   `json:"nodeId"`
	Name          string                   `json:"name"`
	Database      string                   `json:"database"`
	MaxConcurrent int                      `json:"maxConcurrent"`
	GitBin        string                   `json:"gitBin"`
	Roots         []string                 `json:"roots"`
	Projects      []p.ProjectAuthorization `json:"projects"`
}
type sessionConfiguration struct {
	Config     p.SessionConfig
	Repository string
	Workspace  *p.WorkspaceRequest
}

type Runtime struct {
	config             Config
	registry           *engine.Registry
	registration       p.Register
	journal            *journal
	mu                 sync.Mutex
	sessions           map[string]engine.Session
	active             map[string]bool
	wake               chan struct{}
	wg                 sync.WaitGroup
	ctx                context.Context
	cancel             context.CancelFunc
	closed             bool
	cancelTasks        map[string]bool
	sessionConfigs     map[string]sessionConfiguration
	shutdownOnce       sync.Once
	shutdownErr        error
	workspaceTasks     map[string]bool
	workspaceLocks     map[string]*sync.Mutex
	projectPreparation sync.Mutex
	postGateway        *postGateway
	factContext        context.Context
	stopFacts          context.CancelFunc
	factDrain          time.Duration
	factError          error
	terminals          map[string]*terminalProgress
}

func New(config Config, registry *engine.Registry, engines []p.EngineRegistration) (*Runtime, error) {
	return newRuntime(config, registry, engines, nil)
}

func NewWithDatabase(config Config, registry *engine.Registry, engines []p.EngineRegistration, db *sql.DB) (*Runtime, error) {
	return newRuntime(config, registry, engines, db)
}

func newRuntime(config Config, registry *engine.Registry, engines []p.EngineRegistration, db *sql.DB) (*Runtime, error) {
	config.Projects = append([]p.ProjectAuthorization{}, config.Projects...)
	registration := p.Register{NodeID: config.NodeID, Name: config.Name, Version: "dev", MaxConcurrent: config.MaxConcurrent, Engines: engines}
	if err := registration.Validate(); err != nil {
		return nil, err
	}
	if err := validateLocalProjects(config.Projects); err != nil {
		return nil, err
	}
	canonical, err := canonicalAuthorizationRoots(config.Roots)
	if err != nil {
		return nil, err
	}
	config.Roots = canonical
	j := &journal{db: db}
	if db == nil {
		j, err = openJournal(config.Database)
		if err != nil {
			return nil, err
		}
	}
	records, err := j.all()
	if err != nil {
		j.close()
		return nil, err
	}
	for _, record := range records {
		if record.Execution.NodeID != config.NodeID {
			j.close()
			return nil, fmt.Errorf("execution database belongs to another node")
		}
	}
	workspaceCommands, err := j.workspaceCommands()
	if err != nil {
		j.close()
		return nil, err
	}
	for _, command := range workspaceCommands {
		if command.Request.NodeID != config.NodeID {
			j.close()
			return nil, fmt.Errorf("workspace commands belong to another node")
		}
	}
	projectCommands, err := j.projectCommands(false)
	if err != nil {
		j.close()
		return nil, err
	}
	for _, command := range projectCommands {
		if command.Request.NodeID != config.NodeID {
			j.close()
			return nil, fmt.Errorf("project directory commands belong to another node")
		}
	}
	if err := j.recover(); err != nil {
		j.close()
		return nil, err
	}
	records, err = j.all()
	if err != nil {
		j.close()
		return nil, err
	}
	lifetime, cancel := context.WithCancel(context.Background())
	factContext, stopFacts := context.WithCancel(context.Background())
	active := map[string]bool{}
	for _, rec := range records {
		unresolved := rec.Result == nil || (rec.Cleanup != nil && !rec.Cleanup.ConfirmsStop()) || (rec.Cleanup == nil && rec.Result != nil && (rec.Result.Stop == nil || !rec.Result.Stop.ConfirmsStop()))
		if rec.CancelRequested && rec.Cleanup != nil && rec.Cleanup.ConfirmsStop() {
			unresolved = false
		}
		if rec.Kind != "cancel" && unresolved && rec.Receipt.Admission != p.Rejected {
			active[rec.CommandID] = true
		}
	}
	r := &Runtime{config: config, registry: registry, registration: registration, journal: j, sessions: map[string]engine.Session{}, active: active, wake: make(chan struct{}, 1), ctx: lifetime, cancel: cancel, cancelTasks: map[string]bool{}, sessionConfigs: map[string]sessionConfiguration{}, workspaceTasks: map[string]bool{}, workspaceLocks: map[string]*sync.Mutex{}}
	r.factContext, r.stopFacts, r.factDrain, r.terminals = factContext, stopFacts, factDrainTimeout, map[string]*terminalProgress{}
	if err := r.startPostGateway(); err != nil {
		cancel()
		stopFacts()
		j.close()
		return nil, err
	}
	return r, nil
}
func (r *Runtime) notify() {
	select {
	case r.wake <- struct{}{}:
	default:
	}
}
func (r *Runtime) Handle(ctx context.Context, message p.Message) error {
	if err := message.Validate(); err != nil {
		return err
	}
	switch m := message.(type) {
	case *p.PrepareProject:
		return r.prepareProjectCommand(*m)
	case *p.PrepareWorkspace:
		return r.prepareWorkspaceCommand(*m)
	case *p.Dispatch:
		return r.dispatch(ctx, *m)
	case *p.Cancel:
		return r.cancelCommand(*m)
	case *p.Input:
		return r.input(ctx, *m)
	case *p.Ack:
		if m.NodeID != r.config.NodeID {
			return fmt.Errorf("ack belongs to another node")
		}
		return r.journal.ack(m.MessageID)
	case *p.ReconcileRequest:
		return r.reconcile(*m)
	case *p.AgentPostResult:
		return r.acceptAgentPostResult(*m)
	default:
		return fmt.Errorf("unsupported runtime command %T", message)
	}
}
func (r *Runtime) allow(d p.Dispatch) error {
	if err := r.allowRepository(d.Execution.NodeID, d.Execution.ProjectID, d.Config.Cwd); err != nil {
		return err
	}
	for _, registered := range r.registration.Engines {
		if registered.ID == d.Config.EngineID {
			if !registered.Available {
				return fmt.Errorf("engine %q is unavailable: %s", registered.ID, registered.Diagnostic)
			}
			return nil
		}
	}
	return fmt.Errorf("engine %q is not registered on this node", d.Config.EngineID)
}

func (r *Runtime) allowRepository(nodeID, projectID, repository string) error {
	if nodeID != r.config.NodeID {
		return &workspace.PreparationError{Message: "请求指向其他执行节点，请核对项目的执行位置", Cause: fmt.Errorf("dispatch belongs to another node")}
	}
	absolute, _, err := workspace.ProjectPath(r.config.Roots, repository)
	if err != nil {
		return err
	}
	info, err := os.Stat(absolute)
	if err != nil || !info.IsDir() {
		if err == nil {
			err = fmt.Errorf("working directory is not a directory")
		}
		return &workspace.PreparationError{Message: "仓库目录不可用，请检查目录和访问权限", Cause: err}
	}
	directories, err := r.journal.projectDirectories(projectID)
	if err != nil {
		return err
	}
	for _, directory := range directories {
		current, err := filepath.EvalSymlinks(directory.directory)
		if err == nil && current == directory.directory && workspace.SameDirectory(absolute, current) {
			return nil
		}
	}
	for _, project := range r.config.Projects {
		if project.ID != projectID {
			continue
		}
		repository, err := filepath.Abs(project.Repository)
		if err != nil {
			return &workspace.PreparationError{Message: "节点授权的仓库路径无效，请检查本机项目授权", Cause: err}
		}
		repository, err = filepath.EvalSymlinks(repository)
		if err != nil {
			return &workspace.PreparationError{Message: "节点授权的仓库无法访问，请检查本机目录和访问权限", Cause: err}
		}
		repositoryInfo, err := os.Stat(repository)
		if err != nil || !repositoryInfo.IsDir() {
			if err == nil {
				err = fmt.Errorf("authorized project repository is not a directory")
			}
			return &workspace.PreparationError{Message: "节点授权的仓库目录不可用，请检查本机项目授权", Cause: err}
		}
		if !os.SameFile(info, repositoryInfo) {
			return &workspace.PreparationError{Message: "项目仓库与节点授权目录不一致，请核对项目配置和本机授权", Cause: fmt.Errorf("working directory does not match the authorized project repository")}
		}
		return nil
	}
	return &workspace.PreparationError{Message: "项目工作目录尚未在此节点准备，请检查项目目录设置", Cause: fmt.Errorf("project is not locally authorized for this directory")}
}
func (r *Runtime) dispatch(ctx context.Context, d p.Dispatch) error {
	fingerprint, err := p.Encode("command", d)
	if err != nil {
		return err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, exists, err := r.journal.getWorkspaceCommand(d.CommandID); err != nil {
		return err
	} else if exists {
		return engine.ErrConflict
	}
	if _, exists, err := r.journal.getProjectCommand(d.CommandID); err != nil {
		return err
	} else if exists {
		return engine.ErrConflict
	}
	prior, exists, err := r.journal.get(d.CommandID)
	if err != nil {
		return err
	}
	if exists {
		if prior.Fingerprint != string(fingerprint) {
			return fmt.Errorf("command identity conflict")
		}
		err := r.journal.enqueue(prior.Receipt)
		r.notify()
		return err
	}
	receipt := p.Receipt{CommandID: d.CommandID, Execution: d.Execution, Admission: p.Admitted}
	if r.closed {
		receipt.Admission = p.Rejected
		receipt.Failure = &p.Failure{Code: "node_shutdown", Message: "node is shutting down; no input was submitted"}
	}
	if err := r.allow(d); err != nil {
		receipt.Admission = p.Rejected
		receipt.Failure = &p.Failure{Code: "local_policy", Message: err.Error()}
	}
	if receipt.Admission == p.Admitted && len(r.active) >= r.config.MaxConcurrent {
		receipt.Admission = p.Rejected
		receipt.Failure = &p.Failure{Code: "capacity", Message: "local capacity is exhausted"}
	}
	if receipt.Admission == p.Admitted {
		records, err := r.journal.all()
		if err != nil {
			return err
		}
		for _, prior := range records {
			if prior.Kind == "cancel" {
				continue
			}
			if d.Workspace != nil && prior.Workspace != nil && prior.Workspace.ProjectID == d.Execution.ProjectID && prior.Workspace.ID == d.Workspace.ID && r.active[prior.CommandID] {
				receipt.Admission = p.Rejected
				receipt.Failure = &p.Failure{Code: "workspace_busy", Message: "task workspace has an unresolved activity or cleanup"}
				break
			}
			if prior.Execution.SessionID == d.Execution.SessionID && d.Resume == nil && (prior.Result == nil || !prior.Result.SessionNotCreated) && !rejectedBeforeConstruction(prior) {
				receipt.Admission = p.Rejected
				receipt.Failure = &p.Failure{Code: "session_exists", Message: "existing logical session requires an explicit native resume handle"}
				break
			}
			if prior.Execution.SessionID == d.Execution.SessionID && prior.Result == nil && prior.Receipt.Admission != p.Rejected && !(prior.CancelRequested && prior.Cleanup != nil && prior.Cleanup.ConfirmsStop()) {
				receipt.Admission = p.Rejected
				receipt.Failure = &p.Failure{Code: "session_busy", Message: "session has an unresolved activity"}
				break
			}
		}
	}
	rec := record{Kind: "dispatch", Stage: "admitted", CommandID: d.CommandID, Execution: d.Execution, Fingerprint: string(fingerprint), Receipt: receipt}
	known, err := r.journal.all()
	if err != nil {
		return err
	}
	for _, command := range known {
		if command.Kind == "cancel" && command.Execution == d.Execution {
			frame, decodeErr := p.Decode([]byte(command.Fingerprint))
			if decodeErr != nil {
				return decodeErr
			}
			cancel, ok := frame.Message.(*p.Cancel)
			if ok {
				rec.CancelRequested = true
				if cancel.InstanceID != "" {
					rec.Receipt.Admission = p.Unknown
					rec.Receipt.Failure = &p.Failure{Code: "cancel_target_unknown", Message: "an earlier stop targets an unobserved native instance; original input was not replayed"}
				}
			}
		}
	}
	if d.Workspace != nil {
		rec.Workspace = &workspace.Resource{ID: d.Workspace.ID, ProjectID: d.Execution.ProjectID, Key: workspace.Key(d.Execution.ProjectID, d.Workspace.ID), Repository: d.Config.Cwd}
	}
	// Durably register command identity before engine construction or submission.
	if err := r.journal.put(rec, rec.Receipt); err != nil {
		return err
	}
	r.notify()
	if rec.Receipt.Admission == p.Rejected {
		return nil
	}
	r.active[d.CommandID] = true
	if rec.Receipt.Admission == p.Unknown {
		return nil
	}
	r.wg.Add(1)
	go func() { defer r.wg.Done(); r.execute(r.ctx, d) }()
	return nil
}
func (r *Runtime) execute(ctx context.Context, d p.Dispatch) {
	r.mu.Lock()
	initial, _, readErr := r.journal.get(d.CommandID)
	if readErr != nil || initial.Result != nil {
		r.mu.Unlock()
		return
	}
	if initial.CancelRequested {
		if err := r.cancelUnsubmittedLocked(&initial, nil); err != nil {
			log.Printf("persist pre-construction cancellation: %v", err)
		}
		r.mu.Unlock()
		return
	}
	initial.Stage = "opening"
	if err := r.journal.put(initial, initial.Receipt); err != nil {
		r.mu.Unlock()
		return
	}
	cached := r.sessions[d.Execution.SessionID]
	cachedConfig := r.sessionConfigs[d.Execution.SessionID]
	r.mu.Unlock()
	repository := d.Config.Cwd
	if d.Workspace != nil {
		prepared, err := r.prepareWorkspace(ctx, d)
		if err != nil {
			r.refuse(d.CommandID, "workspace_unavailable", err)
			return
		}
		d = prepared
	}
	options := engine.OpenOptions{SessionID: d.Execution.SessionID, Config: d.Config}
	environment, err := r.postEnvironment(d)
	if err != nil {
		r.refuse(d.CommandID, "tool_environment", engine.BeforeOpen(err))
		return
	}
	options.ToolEnvironment = environment
	var session engine.Session
	reused := false
	if d.Workspace == nil && d.Resume != nil && cached != nil && cached.Info().Handle != nil && cached.Info().Handle.NativeID == d.Resume.NativeID && reflect.DeepEqual(cachedConfig.Config, d.Config) {
		if updater, ok := cached.(engine.ToolEnvironmentUpdater); ok {
			if err := updater.SetToolEnvironment(environment); err != nil {
				r.refuse(d.CommandID, "tool_environment", engine.BeforeOpen(err))
				return
			}
			session, reused = cached, true
		} else if !cached.Info().Capabilities.Resume {
			r.refuse(d.CommandID, "tool_environment", engine.BeforeOpen(fmt.Errorf("%w: cached instance cannot replace its tool identity or resume safely", engine.ErrUnsupported)))
			return
		}
	}
	if !reused {
		if cached != nil {
			cleanup, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			proof, closeErr := cached.Close(cleanup)
			cancel()
			if closeErr != nil || !proof.ConfirmsStop() {
				r.refuse(d.CommandID, "cleanup_unproven", engine.ErrUncertain)
				return
			}
			r.mu.Lock()
			if err := r.publishReleaseLocked(cached, proof); err != nil {
				log.Printf("persist runtime release: %v", err)
			}
			delete(r.sessions, d.Execution.SessionID)
			delete(r.sessionConfigs, d.Execution.SessionID)
			r.mu.Unlock()
		}
		if d.Resume != nil {
			session, err = r.registry.Resume(ctx, *d.Resume, options)
		} else {
			session, err = r.registry.Open(ctx, options)
		}
	}
	if err != nil {
		r.refuse(d.CommandID, "engine_open", err)
		return
	}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		cleanup, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		session.Close(cleanup)
		cancel()
		return
	}
	r.sessions[d.Execution.SessionID] = session
	r.sessionConfigs[d.Execution.SessionID] = sessionConfiguration{Config: d.Config, Repository: repository, Workspace: d.Workspace}
	rec, _, err := r.journal.get(d.CommandID)
	if err == nil {
		rec.Receipt.InstanceID = session.Info().InstanceID
		rec.Handle = session.Info().Handle
		rec.Receipt.Handle = rec.Handle
	}
	if err == nil && rec.CancelRequested {
		r.mu.Unlock()
		cleanup, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		proof, closeErr := session.Close(cleanup)
		cancel()
		r.mu.Lock()
		if closeErr == nil && proof.ConfirmsStop() {
			if err := r.cancelUnsubmittedLocked(&rec, &proof); err == nil {
				delete(r.sessions, d.Execution.SessionID)
				delete(r.sessionConfigs, d.Execution.SessionID)
			} else {
				log.Printf("persist constructed cancellation: %v", err)
			}
		}
		r.mu.Unlock()
		return
	}
	if err == nil {
		rec.Receipt.InstanceID = session.Info().InstanceID
		rec.Stage = "submitting"
		err = r.journal.put(rec, rec.Receipt)
	}
	r.mu.Unlock()
	if err != nil {
		if !r.retryIdentity(session, d, err) {
			return
		}
	}
	if !reused {
		r.wg.Add(1)
		go func() { defer r.wg.Done(); r.collect(session) }()
	}
	receipt, submitErr := session.Submit(ctx, p.Input{CommandID: d.CommandID, Execution: d.Execution, InstanceID: session.Info().InstanceID, Text: d.Input})
	r.mu.Lock()
	defer r.mu.Unlock()
	rec, _, err = r.journal.get(d.CommandID)
	if err != nil {
		log.Printf("read execution receipt: %v", err)
		return
	}
	if submitErr != nil {
		receipt = p.Receipt{CommandID: d.CommandID, Execution: d.Execution, InstanceID: session.Info().InstanceID, Admission: p.Unknown, Failure: &p.Failure{Code: "submission_unknown", Message: submitErr.Error()}}
		if errors.Is(submitErr, engine.ErrClosed) || errors.Is(submitErr, engine.ErrConflict) || errors.Is(submitErr, engine.ErrUnsupported) {
			receipt.Admission = p.Rejected
		}
	}
	// A fast terminal event may have already settled this command.
	if rec.Result == nil && rec.ObservedResult == nil {
		receipt.Handle = rec.Handle
		rec.Receipt = receipt
		if err := r.journal.put(rec, receipt); err != nil {
			log.Printf("persist receipt: %v", err)
		}
	}
	r.notify()
}

func (r *Runtime) prepareWorkspace(ctx context.Context, d p.Dispatch) (p.Dispatch, error) {
	resource, err := r.ensureWorkspace(ctx, d.Execution.ProjectID, d.Workspace.ID, d.Config.Cwd, "")
	if err != nil {
		return d, err
	}
	r.mu.Lock()
	rec, _, readErr := r.journal.get(d.CommandID)
	err = readErr
	if err == nil {
		rec.Workspace = &resource
		err = r.journal.put(rec, rec.Receipt)
	}
	r.mu.Unlock()
	if err != nil {
		return d, err
	}
	d.Config.Cwd = resource.Cwd
	return d, nil
}
func (r *Runtime) refuse(commandID, code string, cause error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	rec, exists, err := r.journal.get(commandID)
	if err != nil || !exists {
		log.Printf("read refused command: %v", err)
		return
	}
	rec.Receipt.Admission = p.Rejected
	if errors.Is(cause, engine.ErrUncertain) {
		rec.Receipt.Admission = p.Unknown
	}
	if code == "engine_open" {
		rec.Receipt.Admission = p.Unknown
		var opened *engine.OpenError
		if errors.As(cause, &opened) {
			if opened.BeforeConstruction {
				code = "engine_not_opened"
			}
			if opened.Stop != nil && opened.Stop.Validate() == nil {
				rec.Receipt.Stop = opened.Stop
				if opened.Stop.ConfirmsStop() {
					rec.Receipt.Admission = p.Rejected
				}
			}
			rec.Receipt.InstanceID = opened.InstanceID
			if opened.Handle != nil && opened.Handle.Validate() == nil && opened.Handle.SessionID == rec.Execution.SessionID {
				rec.Handle = opened.Handle
			}
		}
	}
	rec.Receipt.Handle = rec.Handle
	rec.Receipt.Failure = &p.Failure{Code: code, Message: cause.Error()}
	if rec.CancelRequested && rec.Receipt.Admission == p.Rejected {
		if err := r.cancelUnsubmittedLocked(&rec, rec.Receipt.Stop); err != nil {
			log.Printf("persist refused cancellation: %v", err)
		}
		return
	}
	if err := r.journal.put(rec, rec.Receipt); err != nil {
		log.Printf("persist refusal: %v", err)
		return
	}
	if rec.Receipt.Admission == p.Rejected {
		delete(r.active, commandID)
	}
	r.notify()
}
func (r *Runtime) collect(session engine.Session) {
	for update := range session.Updates() {
		if update.Result != nil {
			if err := r.collectTerminal(session, update.Result); err != nil {
				// Shutdown must still consume final engine notifications: Close may
				// be waiting for space in the bounded Updates channel.
				timer := time.NewTimer(time.Second)
				defer timer.Stop()
				for {
					select {
					case _, open := <-session.Updates():
						if !open {
							return
						}
					case <-timer.C:
						return
					}
				}
			}
			continue
		}
		message, err := update.Message()
		if err != nil {
			log.Printf("invalid engine update: %v", err)
			continue
		}
		r.mu.Lock()
		rec, exists, err := r.journal.get(update.Event.CommandID)
		if err == nil && !exists {
			r.mu.Unlock()
			log.Printf("engine update refers to an unknown command")
			continue
		}
		if err == nil {
			if update.Event.Execution != rec.Execution || update.Event.InstanceID != session.Info().InstanceID || rec.Result != nil || update.Event.Seq <= rec.LastSeq {
				r.mu.Unlock()
				continue
			}
			rec.LastSeq = update.Event.Seq
			if update.Event.Kind == p.SessionOpened && update.Event.Handle != nil {
				rec.Handle, rec.Receipt.Handle = update.Event.Handle, update.Event.Handle
			}
			if update.Event.Kind == p.ActivityStarted {
				rec.Started = true
			}
			err = r.journal.put(rec, message)
		}
		r.mu.Unlock()
		if err != nil {
			log.Printf("persist engine fact: %v", err)
			continue
		}
		r.notify()
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	records, err := r.journal.all()
	if err != nil {
		return
	}
	for _, rec := range records {
		if rec.Kind != "cancel" && rec.Execution.SessionID == session.Info().SessionID && rec.Receipt.InstanceID == session.Info().InstanceID && rec.Result == nil && rec.Receipt.Admission != p.Rejected {
			rec.Receipt.Admission = p.Unknown
			rec.Receipt.Failure = &p.Failure{Code: "stream_closed", Message: "engine stream closed without a proven terminal result"}
			if err := r.journal.put(rec, rec.Receipt); err != nil {
				log.Printf("persist unknown execution: %v", err)
			}
		}
	}
	r.notify()
}

func (r *Runtime) reconcile(request p.ReconcileRequest) error {
	if request.NodeID != r.config.NodeID {
		return fmt.Errorf("reconciliation belongs to another node")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	records, err := r.journal.all()
	if err != nil {
		return err
	}
	response := p.ReconcileResponse{NodeID: r.config.NodeID, RequestID: request.RequestID, Observations: []p.Observation{}}
	seen := map[p.Execution]bool{}
	requested := map[p.Execution]bool{}
	for _, cursor := range request.Known {
		requested[cursor.Execution] = true
	}
	for _, rec := range records {
		if rec.Kind == "cancel" {
			continue
		}
		if rec.Result != nil && (rec.Cleanup == nil || !rec.Cleanup.ConfirmsStop()) && (rec.Result.Stop == nil || !rec.Result.Stop.ConfirmsStop()) {
			if session := r.sessions[rec.Execution.SessionID]; session != nil && session.Info().InstanceID == rec.Receipt.InstanceID {
				cleanup, cancel := context.WithTimeout(context.Background(), time.Second)
				proof, closeErr := session.Close(cleanup)
				cancel()
				if closeErr != nil {
					proof.Detail = closeErr.Error()
				}
				if proof.Mode == "" {
					proof.Mode = p.InterruptProcess
					proof.Root = p.ExitUnproven
					proof.Workload = p.ExitUnproven
				}
				rec.LastSeq++
				rec.Cleanup = &proof
				event := p.Event{Execution: rec.Execution, InstanceID: rec.Receipt.InstanceID, CommandID: rec.CommandID, Seq: rec.LastSeq, OccurredAt: time.Now().UTC(), Kind: p.StopReported, Stop: &proof}
				if err := r.journal.put(rec, event); err != nil {
					return err
				}
				if proof.ConfirmsStop() {
					delete(r.sessions, rec.Execution.SessionID)
					delete(r.sessionConfigs, rec.Execution.SessionID)
					delete(r.active, rec.CommandID)
				}
			}
		}
		if !requested[rec.Execution] && (rec.Result != nil || rec.Receipt.Admission == p.Rejected) {
			continue
		}
		observation := p.Observation{Cursor: p.Cursor{Execution: rec.Execution, InstanceID: rec.Receipt.InstanceID, LastSeq: rec.LastSeq}, State: "unknown", Result: rec.Result, Handle: rec.Handle}
		if rec.Result != nil {
			observation.State = string(rec.Result.State)
			observation.LastSeq = rec.Result.Seq
			observation.InstanceID = rec.Result.InstanceID
		} else if rec.ObservedResult == nil && r.terminals[rec.CommandID] == nil && r.active[rec.CommandID] && rec.Started && r.sessions[rec.Execution.SessionID] != nil && !r.sessions[rec.Execution.SessionID].Info().Uncertain {
			observation.State = "running"
		} else if rec.ObservedResult == nil && r.active[rec.CommandID] && !rec.Started && rec.Stage == "admitted" && rec.Receipt.Admission == p.Admitted && r.ctx.Err() == nil {
			observation.State = "queued"
		}
		response.Observations = append(response.Observations, observation)
		seen[rec.Execution] = true
	}
	for _, cursor := range request.Known {
		if !seen[cursor.Execution] {
			response.Observations = append(response.Observations, p.Observation{Cursor: cursor, State: "unknown"})
		}
	}
	if len(response.Observations) == 0 {
		err = r.journal.enqueue(response)
	} else {
		for _, observation := range response.Observations {
			part := p.ReconcileResponse{NodeID: response.NodeID, RequestID: request.RequestID, Observations: []p.Observation{observation}}
			encoded, encodeErr := p.Encode("reconciliation-size-check", part)
			if encodeErr != nil {
				return encodeErr
			}
			if len(encoded) > 4<<20 {
				return fmt.Errorf("single reconciliation observation exceeds 4 MiB")
			}
			if err = r.journal.enqueue(part); err != nil {
				break
			}
		}
	}
	r.notify()
	return err
}
func (r *Runtime) quiesce() error {
	r.mu.Lock()
	drain := time.AfterFunc(r.factDrain, r.stopFacts)
	defer drain.Stop()
	r.closed = true
	r.cancel()
	sessions := []engine.Session{}
	terminals := map[string]*terminalProgress{}
	for _, progress := range r.terminals {
		terminals[progress.result.InstanceID] = progress
	}
	for _, s := range r.sessions {
		sessions = append(sessions, s)
	}
	r.mu.Unlock()
	var problems []error
	type released struct {
		session engine.Session
		proof   p.StopEvidence
	}
	proofs := []released{}
	for _, s := range sessions {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		var proof p.StopEvidence
		var err error
		if pending := terminals[s.Info().InstanceID]; pending != nil {
			var observed *p.StopEvidence
			observed, err = r.closeTerminal(ctx, s, pending)
			if observed != nil {
				proof = *observed
			}
		} else {
			proof, err = s.Close(ctx)
		}
		proofs = append(proofs, released{s, proof})
		cancel()
		problems = append(problems, err)
	}
	r.wg.Wait()
	for _, entry := range proofs {
		if entry.proof.Validate() == nil {
			r.persistTerminal("shutdown cleanup", func() error {
				r.mu.Lock()
				defer r.mu.Unlock()
				return r.publishReleaseLocked(entry.session, entry.proof)
			})
		}
	}
	r.stopFacts()
	return errors.Join(append(problems, r.factError)...)
}
func (r *Runtime) Quiesce() error {
	r.shutdownOnce.Do(func() { r.shutdownErr = r.quiesce() })
	return r.shutdownErr
}
func (r *Runtime) Close() error {
	err := r.Quiesce()
	if r.postGateway != nil {
		err = errors.Join(err, r.postGateway.close())
	}
	return errors.Join(err, r.journal.close())
}
func (r *Runtime) Flush(ctx context.Context) error {
	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	for {
		pending, err := r.journal.hasPending()
		if err != nil {
			return err
		}
		if !pending {
			return nil
		}
		r.notify()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
}

func canonicalAuthorizationRoots(roots []string) ([]string, error) {
	canonical := make([]string, len(roots))
	if len(roots) == 0 {
		return nil, fmt.Errorf("at least one local root is required")
	}
	for i, root := range roots {
		absolute, err := filepath.Abs(root)
		if err != nil {
			return nil, err
		}
		absolute, err = filepath.EvalSymlinks(absolute)
		if err != nil {
			return nil, err
		}
		info, err := os.Stat(absolute)
		if err != nil || !info.IsDir() {
			return nil, fmt.Errorf("local root is not a directory")
		}
		canonical[i] = absolute
	}
	return canonical, nil
}

func (r *Runtime) UpdateAuthorization(roots []string, projects []p.ProjectAuthorization) error {
	canonical, err := canonicalAuthorizationRoots(roots)
	if err != nil {
		return err
	}
	if err := validateLocalProjects(projects); err != nil {
		return err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return engine.ErrClosed
	}
	r.config.Roots = canonical
	r.config.Projects = append([]p.ProjectAuthorization{}, projects...)
	return nil
}

func validateLocalProjects(projects []p.ProjectAuthorization) error {
	seen := map[string]bool{}
	for _, project := range projects {
		if strings.TrimSpace(project.ID) == "" || strings.TrimSpace(project.Repository) == "" {
			return fmt.Errorf("local project id and repository are required")
		}
		if seen[project.ID] {
			return fmt.Errorf("duplicate local project %q", project.ID)
		}
		seen[project.ID] = true
	}
	return nil
}

// Caller holds mu. Releasing an idle native runtime gets its own fact and cannot
// rewrite the original result or steal a sequence from a later active turn.
func (r *Runtime) publishReleaseLocked(session engine.Session, proof p.StopEvidence) error {
	records, err := r.journal.all()
	if err != nil {
		return err
	}
	var latest *record
	var maxSeq uint64
	for _, rec := range records {
		if rec.Kind == "cancel" || rec.Receipt.InstanceID != session.Info().InstanceID {
			continue
		}
		if rec.Result == nil && rec.Receipt.Admission != p.Rejected {
			return nil
		}
		if rec.LastSeq > maxSeq {
			maxSeq = rec.LastSeq
			copy := rec
			latest = &copy
		}
	}
	if latest == nil || (latest.Cleanup != nil && latest.Cleanup.ConfirmsStop() && !latest.Cleanup.SessionUsable) {
		return nil
	}
	latest.LastSeq = maxSeq + 1
	latest.Cleanup = &proof
	event := p.Event{Execution: latest.Execution, CommandID: latest.CommandID, InstanceID: session.Info().InstanceID, Seq: latest.LastSeq, OccurredAt: time.Now().UTC(), Kind: p.StopReported, Stop: &proof}
	if err := r.journal.put(*latest, event); err != nil {
		return err
	}
	r.notify()
	return nil
}
