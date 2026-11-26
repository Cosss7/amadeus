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
	"sync"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/workspace"
)

func newID() string { return rand.Text() }

type Config struct {
	NodeID        string   `json:"nodeId"`
	Name          string   `json:"name"`
	MaxConcurrent int      `json:"maxConcurrent"`
	GitBin        string   `json:"gitBin"`
	Roots         []string `json:"roots"`
}
type Runtime struct {
	config             Config
	registry           *engine.Registry
	registration       p.Register
	journal            *journal
	mu                 sync.Mutex
	sessions           map[string]*liveSession
	active             map[string]bool
	wake               chan struct{}
	wg                 sync.WaitGroup
	ctx                context.Context
	cancel             context.CancelFunc
	closed             bool
	cancelTasks        map[string]bool
	sessionConfigs     map[string]p.SessionConfig
	shutdownOnce       sync.Once
	shutdownErr        error
	workspaceTasks     map[string]bool
	workspaceLocks     map[string]*sync.Mutex
	projectPreparation sync.Mutex
	postGateway        *postGateway
	threadToolHandler  func(context.Context, p.ThreadToolRequest) (any, error)
	factContext        context.Context
	stopFacts          context.CancelFunc
	factDrain          time.Duration
	factError          error
	terminals          map[string]*terminalProgress
}

func NewWithDatabase(config Config, registry *engine.Registry, engines []p.EngineRegistration, db *sql.DB) (*Runtime, error) {
	registration := p.Register{NodeID: config.NodeID, Name: config.Name, Version: "dev", MaxConcurrent: config.MaxConcurrent, Engines: engines}
	if err := registration.Validate(); err != nil {
		return nil, err
	}
	canonical, err := canonicalAuthorizationRoots(config.Roots)
	if err != nil {
		return nil, err
	}
	config.Roots = canonical
	j := &journal{db: db}
	records, err := j.all()
	if err != nil {
		return nil, err
	}
	for _, record := range records {
		if record.Execution.NodeID != config.NodeID {
			return nil, fmt.Errorf("execution database belongs to another node")
		}
	}
	workspaceCommands, err := j.workspaceCommands()
	if err != nil {
		return nil, err
	}
	for _, command := range workspaceCommands {
		if command.Request.NodeID != config.NodeID {
			return nil, fmt.Errorf("workspace commands belong to another node")
		}
	}
	projectCommands, err := j.projectCommands()
	if err != nil {
		return nil, err
	}
	for _, command := range projectCommands {
		if command.Request.NodeID != config.NodeID {
			return nil, fmt.Errorf("project directory commands belong to another node")
		}
	}
	if err := j.recover(); err != nil {
		return nil, err
	}
	records, err = j.all()
	if err != nil {
		return nil, err
	}
	lifetime, cancel := context.WithCancel(context.Background())
	factContext, stopFacts := context.WithCancel(context.Background())
	active := map[string]bool{}
	for _, rec := range records {
		if rec.Kind == "dispatch" && (releaseProof(rec, nil) == nil || rec.ObservedResult != nil && rec.Result == nil) {
			active[rec.CommandID] = true
		}
	}
	r := &Runtime{config: config, registry: registry, registration: registration, journal: j, sessions: map[string]*liveSession{}, active: active, wake: make(chan struct{}, 1), ctx: lifetime, cancel: cancel, cancelTasks: map[string]bool{}, sessionConfigs: map[string]p.SessionConfig{}, workspaceTasks: map[string]bool{}, workspaceLocks: map[string]*sync.Mutex{}}
	r.factContext, r.stopFacts, r.factDrain, r.terminals = factContext, stopFacts, factDrainTimeout, map[string]*terminalProgress{}
	if err := r.startPostGateway(); err != nil {
		cancel()
		stopFacts()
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
	case *p.AgentPostResult:
		return r.acceptAgentPostResult(*m)
	default:
		return fmt.Errorf("unsupported runtime command %T", message)
	}
}
func (r *Runtime) allow(d p.Dispatch) error {
	if d.Config.Role == "router" {
		if d.Execution.NodeID != r.config.NodeID || d.Workspace != nil || filepath.Clean(d.Config.Cwd) != filepath.Clean(os.TempDir()) {
			return fmt.Errorf("Router execution requires the local node and its temporary working directory")
		}
	} else if err := r.allowRepository(d.Execution.NodeID, d.Execution.ProjectID, d.Config.Cwd); err != nil {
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
	absolute, err := workspace.ProjectPath(r.config.Roots, repository)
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
	_, err = r.journal.boundProjectDirectory(projectID, absolute)
	return err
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
		receipt.Retryable = true
	} else if err := r.allow(d); err != nil {
		receipt.Admission = p.Rejected
		receipt.Failure = &p.Failure{Code: "local_policy", Message: err.Error()}
	}
	if receipt.Admission == p.Admitted && len(r.active) >= r.config.MaxConcurrent {
		receipt.Admission = p.Rejected
		receipt.Failure = &p.Failure{Code: "capacity", Message: "local capacity is exhausted"}
		receipt.Retryable = true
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
			if prior.Execution.SessionID == d.Execution.SessionID && d.Resume == nil && (prior.Result == nil || !prior.Result.SessionNotCreated) && !prior.Receipt.SessionNotCreated {
				receipt.Admission = p.Rejected
				receipt.Failure = &p.Failure{Code: "session_exists", Message: "existing logical session requires an explicit native resume handle"}
				break
			}
			if prior.Execution.SessionID == d.Execution.SessionID && r.active[prior.CommandID] {
				receipt.Admission = p.Rejected
				receipt.Failure = &p.Failure{Code: "session_busy", Message: "session has an unresolved activity or cleanup"}
				break
			}
		}
	}
	if receipt.Admission == p.Rejected {
		receipt.Phase, receipt.Stop, receipt.SessionNotCreated = p.PhasePrepare, noProcess(), d.Resume == nil
	} else {
		receipt.NodeAdmitted = true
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
				if cancel.InstanceID != "" && rec.Receipt.NodeAdmitted {
					rec.Receipt.Admission = p.Unknown
					rec.Receipt.Phase = p.PhaseSubmit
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
	if err := r.journal.put(initial); err != nil {
		r.mu.Unlock()
		return
	}
	cached := r.sessions[d.Execution.SessionID]
	canReuse := cached != nil && !cached.updatesClosed
	cachedConfig := r.sessionConfigs[d.Execution.SessionID]
	r.mu.Unlock()
	if d.Workspace != nil {
		prepared, err := r.prepareWorkspace(ctx, d)
		if err != nil {
			r.refuse(d.CommandID, "workspace_unavailable", engine.BeforeOpen(err))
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
	var session *liveSession
	reused := false
	if d.Workspace == nil && d.Resume != nil && canReuse && cached.Info().Handle != nil && cached.Info().Handle.NativeID == d.Resume.NativeID && reflect.DeepEqual(cachedConfig, d.Config) {
		if updater, ok := cached.Session.(engine.ToolEnvironmentUpdater); ok {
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
			if closeErr != nil || !proof.ConfirmsRelease(true) {
				r.refuse(d.CommandID, "cleanup_unproven", engine.FailedOpenSession(errors.Join(engine.ErrUncertain, closeErr), cached.Session, proof))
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
		var opened engine.Session
		if d.Resume != nil {
			opened, err = r.registry.Resume(ctx, *d.Resume, options)
		} else {
			opened, err = r.registry.Open(ctx, options)
		}
		if err == nil {
			session = &liveSession{Session: opened}
		}
	}
	if err != nil {
		r.refuse(d.CommandID, "engine_open", err)
		return
	}
	r.mu.Lock()
	if r.closed || reused && session.updatesClosed {
		r.mu.Unlock()
		cleanup, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		proof, closeErr := session.Close(cleanup)
		cancel()
		r.refuse(d.CommandID, "engine_open_interrupted", engine.FailedOpenSession(errors.Join(errors.New("engine became unavailable before input submission"), closeErr), session.Session, proof))
		return
	}
	r.sessions[d.Execution.SessionID] = session
	r.sessionConfigs[d.Execution.SessionID] = d.Config
	rec, _, err := r.journal.get(d.CommandID)
	if err == nil {
		rec.Receipt.InstanceID = session.Info().InstanceID
		rec.Handle = session.Info().Handle
		rec.Receipt.Handle = rec.Handle
	}
	if err == nil && rec.CancelRequested {
		r.mu.Unlock()
		r.cancelConstructedSession(session, d)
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
	if submitErr != nil {
		receipt = p.Receipt{CommandID: d.CommandID, Execution: d.Execution, InstanceID: session.Info().InstanceID, Admission: p.Unknown, Phase: p.PhaseSubmit, Failure: &p.Failure{Code: "submission_unknown", Message: submitErr.Error(), UserMessage: "无法确认引擎是否收到本轮输入"}}
		var unsubmitted *engine.UnsubmittedError
		if errors.As(submitErr, &unsubmitted) {
			receipt.Admission = p.Rejected
			receipt.Failure.Code = "input_not_submitted"
			receipt.Failure.UserMessage = "本轮输入未提交给引擎"
		}
	}
	var saved bool
	if err := r.persistTerminal("input receipt", func() error {
		r.mu.Lock()
		defer r.mu.Unlock()
		current, exists, err := r.journal.get(d.CommandID)
		if err != nil || !exists {
			return err
		}
		err = r.saveSubmissionLocked(current, receipt)
		if errors.Is(err, engine.ErrConflict) {
			log.Printf("ignore conflicting input receipt: %v", err)
			return nil
		}
		saved = err == nil
		return err
	}); err != nil || !saved {
		return
	}
	if receipt.Admission == p.Rejected {
		if err := r.cleanupRejected(session, d.CommandID); err != nil {
			log.Printf("persist rejected execution cleanup: %v", err)
		}
	}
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
		err = r.journal.put(rec)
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
	rec.Receipt.Admission, rec.Receipt.Phase = p.Rejected, p.PhasePrepare
	var opened *engine.OpenError
	if errors.As(cause, &opened) {
		if opened.BeforeConstruction {
			rec.Receipt.SessionNotCreated = rec.requestedFirstSession()
			if code == "engine_open" {
				code = "engine_not_opened"
			}
		}
		if opened.Stop != nil && opened.Stop.Validate() == nil {
			rec.Receipt.Stop = opened.Stop
		}
		rec.Receipt.InstanceID = opened.InstanceID
		if opened.Handle != nil && opened.Handle.Validate() == nil && opened.Handle.SessionID == rec.Execution.SessionID {
			rec.Handle = opened.Handle
		}
		if opened.Session != nil && !opened.Stop.ConfirmsRelease(rec.Workspace != nil) && r.sessions[rec.Execution.SessionID] == nil {
			r.sessions[rec.Execution.SessionID] = &liveSession{Session: opened.Session}
		}
	}
	rec.Receipt.Handle = rec.Handle
	rec.Receipt.Failure = &p.Failure{Code: code, Message: cause.Error(), UserMessage: "执行准备失败，本轮输入未提交"}
	if err := r.journal.put(rec, rec.Receipt); err != nil {
		log.Printf("persist refusal: %v", err)
		return
	}
	if proof := releaseProof(rec, nil); proof != nil {
		r.releaseLocked(rec, proof.SessionUsable)
	}
	r.notify()
}
func (r *Runtime) collect(session *liveSession) {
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
		if update.Issue != nil || update.Receipt != nil {
			r.collectEvidence(session, update)
			continue
		}
		_ = r.persistTerminal("engine event", func() error {
			r.mu.Lock()
			defer r.mu.Unlock()
			rec, exists, err := r.journal.get(update.Event.CommandID)
			if err != nil || !exists {
				return err
			}
			if update.Event.Execution != rec.Execution || update.Event.InstanceID != session.Info().InstanceID || rec.Result != nil || update.Event.Seq <= rec.LastSeq {
				return nil
			}
			rec.LastSeq = update.Event.Seq
			if update.Event.Kind == p.SessionOpened && update.Event.Handle != nil {
				rec.Handle, rec.Receipt.Handle = update.Event.Handle, update.Event.Handle
			}
			if update.Event.Kind == p.ActivityStarted {
				rec.Started = true
			}
			if err := r.journal.put(rec, message); err != nil {
				return err
			}
			r.notify()
			return nil
		})
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	session.updatesClosed = true
	records, err := r.journal.all()
	if err != nil {
		return
	}
	for _, rec := range records {
		if rec.Kind == "dispatch" && rec.Execution.SessionID == session.Info().SessionID && rec.Receipt.InstanceID == session.Info().InstanceID && rec.Result == nil && rec.ObservedResult == nil && rec.Receipt.Admission != p.Rejected && !rec.hasIssue(p.PhaseObserve) && releaseProof(rec, nil) == nil {
			issue := executionIssue(rec, p.PhaseObserve, "stream_closed", "engine stream closed without a proven terminal result", "执行连接已关闭，结果需要核实", nil)
			if err := r.journal.saveIssue(rec, issue); err != nil {
				log.Printf("persist unknown execution: %v", err)
			}
		}
	}
	r.notify()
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
	return err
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

func (r *Runtime) UpdateAuthorization(roots []string) error {
	canonical, err := canonicalAuthorizationRoots(roots)
	if err != nil {
		return err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return engine.ErrClosed
	}
	r.config.Roots = canonical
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
	instance := session.Info().InstanceID
	for _, rec := range records {
		if rec.Kind == "dispatch" && rec.Receipt.InstanceID == instance {
			copy := rec
			latest = &copy
		}
	}
	if latest == nil || latest.Cleanup.ConfirmsRelease(true) {
		return nil
	}
	if latest.Result == nil && latest.Receipt.Admission != p.Rejected {
		issue := executionIssue(*latest, p.PhaseCleanup, "result_unconfirmed", "engine closed without a confirmed result", "执行已中断，结果未确认", &proof)
		if !proof.ConfirmsRelease(latest.Workspace != nil) {
			issue = executionIssue(*latest, p.PhaseCleanup, "cleanup_unproven", "engine shutdown did not prove resource release", "执行资源尚未确认释放", &proof)
		}
		if err := r.journal.saveIssue(*latest, issue); err != nil {
			return err
		}
		if issue.Stop.ConfirmsRelease(latest.Workspace != nil) {
			r.releaseLocked(*latest, false)
		}
		r.notify()
		return nil
	}
	if err := r.saveStopObservationLocked(*latest, proof); err != nil {
		return err
	}
	if proof.ConfirmsRelease(latest.Workspace != nil) {
		r.releaseLocked(*latest, false)
	}
	return nil
}
