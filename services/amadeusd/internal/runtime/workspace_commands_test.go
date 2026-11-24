package runtime

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/workspace"
)

func noEngineRuntime(t *testing.T, config runtimeFixtureConfig) *runtimeFixture {
	t.Helper()
	r, err := newRuntimeFixture(config, &engine.Registry{}, []p.EngineRegistration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.Close() })
	return r
}

func workspaceRequest(config runtimeFixtureConfig, id string) p.PrepareWorkspace {
	return p.PrepareWorkspace{CommandID: "prepare-" + id, NodeID: config.NodeID, ProjectID: "project", WorkspaceID: id, ThreadID: "thread-" + id, Repository: config.projectDirectory}
}

func waitWorkspaceCommand(t *testing.T, r *runtimeFixture, id string) workspaceCommand {
	t.Helper()
	deadline := time.Now().Add(6 * time.Second)
	for {
		r.mu.Lock()
		command, exists, err := r.journal.getWorkspaceCommand(id)
		r.mu.Unlock()
		if err != nil {
			t.Fatal(err)
		}
		if exists && command.Result != nil {
			return command
		}
		if time.Now().After(deadline) {
			t.Fatalf("workspace command did not settle: %+v", command)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestWorkspacePreparationReplayUsesStableResultWithoutEngine(t *testing.T) {
	config := testConfig(t)
	gitFixture(t, config.Roots[0])
	r := noEngineRuntime(t, config)
	request := workspaceRequest(config, "thread")
	if err := r.Handle(context.Background(), &request); err != nil {
		t.Fatal(err)
	}
	first := waitWorkspaceCommand(t, r, request.CommandID)
	if first.Result.State != "ready" || first.Result.Cwd == request.Repository || first.Result.BaseRevision == "" {
		t.Fatal(first)
	}
	if len(r.sessions) != 0 || len(r.active) != 0 {
		t.Fatal("workspace preparation created model resources")
	}
	marker := filepath.Join(first.Result.Cwd, "main.txt")
	if err := os.WriteFile(marker, []byte("preserve these changes\n"), 0600); err != nil {
		t.Fatal(err)
	}
	frames, err := r.journal.pending()
	if err != nil || len(frames) != 1 {
		t.Fatal(frames, err)
	}
	frame := frames[0]
	if frame.ID != first.MessageID {
		t.Fatal(frame)
	}
	// Simulate the application consuming the pending frame.
	if _, err := r.journal.db.Exec("delete from outbox where id=?", first.MessageID); err != nil {
		t.Fatal(err)
	}
	if frames, err := r.journal.pending(); err != nil || len(frames) != 0 {
		t.Fatal(frames, err)
	}
	if err := r.Handle(context.Background(), &request); err != nil {
		t.Fatal(err)
	}
	replayed := waitWorkspaceCommand(t, r, request.CommandID)
	if !reflect.DeepEqual(first, replayed) {
		t.Fatal("replay replaced a prepared workspace or result", first, replayed)
	}
	frames, err = r.journal.pending()
	if err != nil || len(frames) != 1 {
		t.Fatal(frames, err)
	}
	frame = frames[0]
	if frame.ID != first.MessageID {
		t.Fatal("replay changed the fact identity", frame)
	}
	conflict := request
	conflict.WorkspaceID = "other"
	if err := r.Handle(context.Background(), &conflict); !errors.Is(err, engine.ErrConflict) {
		t.Fatal("command identity conflict was accepted", err)
	}
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	r = noEngineRuntime(t, config)
	if err := r.Handle(context.Background(), &request); err != nil {
		t.Fatal(err)
	}
	afterRestart := waitWorkspaceCommand(t, r, request.CommandID)
	if !reflect.DeepEqual(first, afterRestart) {
		t.Fatal("restart changed a durable workspace result", afterRestart)
	}
	if data, err := os.ReadFile(marker); err != nil || string(data) != "preserve these changes\n" {
		t.Fatal("replay overwrote the worktree", string(data), err)
	}
}

func TestWorkspacePreparationFailureCanBeRetriedWithNewCommand(t *testing.T) {
	config := testConfig(t)
	initUnbornGitFixture(t, config.Roots[0])
	r := noEngineRuntime(t, config)
	request := workspaceRequest(config, "thread")
	if err := r.Handle(context.Background(), &request); err != nil {
		t.Fatal(err)
	}
	failed := waitWorkspaceCommand(t, r, request.CommandID)
	if failed.Result.State != "failed" || failed.Result.Failure == nil {
		t.Fatal(failed)
	}
	gitFixture(t, config.Roots[0])
	if err := r.Handle(context.Background(), &request); err != nil {
		t.Fatal(err)
	}
	if replay := waitWorkspaceCommand(t, r, request.CommandID); !reflect.DeepEqual(replay, failed) {
		t.Fatal("failed command was silently reexecuted", replay)
	}
	request.CommandID = "retry-fixed-environment"
	if err := r.Handle(context.Background(), &request); err != nil {
		t.Fatal(err)
	}
	ready := waitWorkspaceCommand(t, r, request.CommandID)
	if ready.Result.State != "ready" || ready.Result.WorkspaceID != failed.Request.WorkspaceID {
		t.Fatal(ready)
	}
}

func TestPendingWorkspacePreparationRecoversReservedResource(t *testing.T) {
	config := testConfig(t)
	gitFixture(t, config.Roots[0])
	r := noEngineRuntime(t, config)
	request := workspaceRequest(config, "thread")
	command := workspaceCommand{Request: request, MessageID: "interrupted-workspace-result"}
	if err := r.journal.putWorkspaceCommand(command, false); err != nil {
		t.Fatal(err)
	}
	git := workspace.Git(config.GitBin)
	reserved, err := git.Plan(context.Background(), request.Repository, request.ProjectID, request.WorkspaceID)
	if err != nil {
		t.Fatal(err)
	}
	if err := r.journal.putWorkspace(reserved); err != nil {
		t.Fatal(err)
	}
	prepared, err := git.Ensure(context.Background(), reserved, request.Repository)
	if err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(prepared.Cwd, "main.txt")
	if err := os.WriteFile(marker, []byte("changes before the readiness commit"), 0600); err != nil {
		t.Fatal(err)
	}
	// Simulate a crash after git worktree add, before persisting readiness/result.
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	r = noEngineRuntime(t, config)
	if current, _, err := r.journal.getWorkspaceCommand(request.CommandID); err != nil || current.Result != nil {
		t.Fatal("startup invented a workspace outcome", current, err)
	}
	if err := r.Handle(context.Background(), &request); err != nil {
		t.Fatal(err)
	}
	recovered := waitWorkspaceCommand(t, r, request.CommandID)
	if recovered.Result.State != "ready" || recovered.MessageID != command.MessageID || recovered.Result.Cwd != reserved.Cwd || recovered.Result.BaseRevision != reserved.BaseRevision {
		t.Fatal("recovery changed the reserved resource", recovered)
	}
	if data, err := os.ReadFile(marker); err != nil || string(data) != "changes before the readiness commit" {
		t.Fatal("recovery replaced existing work", string(data), err)
	}
}

func TestWorkspacePreparationRequiresExactRepositoryAuthorization(t *testing.T) {
	for _, kind := range []string{"node", "project", "sibling repository", "outside roots"} {
		t.Run(kind, func(t *testing.T) {
			config := testConfig(t)
			request := workspaceRequest(config, "thread")
			switch kind {
			case "node":
				request.NodeID = "another-node"
			case "project":
				request.ProjectID = "unauthorized-project"
			case "sibling repository":
				for _, name := range []string{"authorized", "sibling"} {
					if err := os.Mkdir(filepath.Join(config.Roots[0], name), 0700); err != nil {
						t.Fatal(err)
					}
				}
				config.projectDirectory = filepath.Join(config.Roots[0], "authorized")
				request.Repository = filepath.Join(config.Roots[0], "sibling")
			}
			r := noEngineRuntime(t, config)
			if kind == "outside roots" {
				if err := r.UpdateAuthorization([]string{t.TempDir()}); err != nil {
					t.Fatal(err)
				}
			}
			err := r.Handle(context.Background(), &request)
			if kind == "node" {
				if err == nil {
					t.Fatal("accepted a command for another node")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			command := waitWorkspaceCommand(t, r, request.CommandID)
			if command.Result.State != "failed" || command.Result.Failure.Code != "local_policy" {
				t.Fatal(command)
			}
			if command.Diagnostic == "" || command.Diagnostic == command.Result.Failure.Message || strings.Contains(command.Result.Failure.Message, "working directory") {
				t.Fatal("authorization reason did not separate user feedback from its diagnostic", command)
			}
			if len(r.sessions) != 0 || len(r.active) != 0 {
				t.Fatal("unauthorized workspace created model resources")
			}
		})
	}
}

func initUnbornGitFixture(t *testing.T, root string) {
	t.Helper()
	executable := os.Getenv("AMADEUS_GIT_BIN")
	if executable == "" {
		executable = "git"
	}
	initialize := exec.Command(executable, "-C", root, "init", "-q")
	if output, err := initialize.CombinedOutput(); err != nil {
		t.Fatalf("initialize empty fixture: %v: %s", err, output)
	}
}

func TestUnbornRepositoryHasActionableReasonAndDurableDiagnostic(t *testing.T) {
	config := testConfig(t)
	initUnbornGitFixture(t, config.Roots[0])
	r := noEngineRuntime(t, config)
	request := workspaceRequest(config, "no-first-commit")
	if err := r.Handle(context.Background(), &request); err != nil {
		t.Fatal(err)
	}
	command := waitWorkspaceCommand(t, r, request.CommandID)
	if command.Result.State != "failed" || command.Result.Failure == nil || !strings.Contains(command.Result.Failure.Message, "首次提交") {
		t.Fatal("empty repository did not explain the missing first commit", command)
	}
	if !strings.Contains(command.Diagnostic, "rev-parse HEAD") || command.Diagnostic == command.Result.Failure.Message {
		t.Fatal("original Git command diagnostic was lost", command)
	}
	for _, raw := range []string{"rev-parse", "exit status", "git.exe", "\n"} {
		if strings.Contains(command.Result.Failure.Message, raw) {
			t.Fatal("user feedback exposes raw execution diagnostics", command.Result.Failure.Message)
		}
	}
	frames, err := r.journal.pending()
	if err != nil || len(frames) != 1 {
		t.Fatal(frames, err)
	}
	encoded, err := p.Encode(frames[0].ID, frames[0].Message)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), "rev-parse HEAD") || strings.Contains(string(encoded), `"diagnostic"`) {
		t.Fatal("workspace result leaked the private diagnostic", string(encoded))
	}
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	r = noEngineRuntime(t, config)
	saved, _, err := r.journal.getWorkspaceCommand(request.CommandID)
	if err != nil || !reflect.DeepEqual(saved, command) {
		t.Fatal("restart lost the failure reason or original diagnostic", saved, err)
	}
}

func TestIndependentWorkspacesAndShutdownDoNotLeakPreparationTasks(t *testing.T) {
	config := testConfig(t)
	gitFixture(t, config.Roots[0])
	r := noEngineRuntime(t, config)
	blocked := workspaceRequest(config, "blocked")
	lock := &sync.Mutex{}
	lock.Lock()
	locked := true
	defer func() {
		if locked {
			lock.Unlock()
		}
	}()
	r.workspaceLocks[workspace.Key(blocked.ProjectID, blocked.WorkspaceID)] = lock
	if err := r.Handle(context.Background(), &blocked); err != nil {
		t.Fatal(err)
	}
	other := workspaceRequest(config, "other")
	if err := r.Handle(context.Background(), &other); err != nil {
		t.Fatal(err)
	}
	if command := waitWorkspaceCommand(t, r, other.CommandID); command.Result.State != "ready" {
		t.Fatal(command)
	}
	stopped := make(chan error, 1)
	go func() { stopped <- r.Quiesce() }()
	select {
	case <-r.ctx.Done():
	case <-time.After(time.Second):
		t.Fatal("shutdown did not cancel pending preparation")
	}
	if err := r.Handle(context.Background(), &other); !errors.Is(err, engine.ErrClosed) {
		t.Fatal("shutdown admitted a new workspace preparation", err)
	}
	lock.Unlock()
	locked = false
	select {
	case err := <-stopped:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("shutdown did not wait for preparation tasks")
	}
	pending, _, err := r.journal.getWorkspaceCommand(blocked.CommandID)
	if err != nil || pending.Result != nil {
		t.Fatal("interrupted preparation was incorrectly settled", pending, err)
	}
	if len(r.workspaceTasks) != 0 {
		t.Fatal("shutdown left workspace tasks registered")
	}
}

func TestConcurrentWorkspacePreparationsReuseOneResource(t *testing.T) {
	config := testConfig(t)
	gitFixture(t, config.Roots[0])
	r := noEngineRuntime(t, config)
	const commands = 6
	var wg sync.WaitGroup
	failures := make(chan error, commands*2)
	for index := 0; index < commands; index++ {
		for duplicate := 0; duplicate < 2; duplicate++ {
			wg.Add(1)
			go func(index int) {
				defer wg.Done()
				request := workspaceRequest(config, "shared")
				request.CommandID = fmt.Sprintf("parallel-%d", index)
				failures <- r.Handle(context.Background(), &request)
			}(index)
		}
	}
	wg.Wait()
	close(failures)
	for err := range failures {
		if err != nil {
			t.Fatal(err)
		}
	}
	var cwd, base string
	for index := 0; index < commands; index++ {
		command := waitWorkspaceCommand(t, r, fmt.Sprintf("parallel-%d", index))
		if command.Result.State != "ready" {
			t.Fatal(command)
		}
		if index == 0 {
			cwd, base = command.Result.Cwd, command.Result.BaseRevision
		}
		if command.Result.Cwd != cwd || command.Result.BaseRevision != base {
			t.Fatal("parallel preparation changed the resource", command)
		}
	}
	frames, err := r.journal.pending()
	if err != nil || len(frames) != commands {
		t.Fatal("duplicate command produced duplicate facts", len(frames), err)
	}
	var resources int
	if err := r.journal.db.QueryRow("select count(*) from runtime_workspace").Scan(&resources); err != nil || resources != 1 {
		t.Fatal(resources, err)
	}
}

func TestWorkspacePreparationDoesNotConsumeModelCapacity(t *testing.T) {
	config := testConfig(t)
	config.MaxConcurrent = 1
	gitFixture(t, config.Roots[0])
	r, driver := deliveryRuntime(t, config)
	dispatch := testDispatch(config)
	if err := r.Handle(context.Background(), &dispatch); err != nil {
		t.Fatal(err)
	}
	waitRecord(t, r, func(rec record) bool { return rec.Started })
	r.mu.Lock()
	handle := r.sessions[dispatch.Execution.SessionID].Info().Handle
	r.mu.Unlock()
	before := len(driver.History(handle.NativeID))
	request := workspaceRequest(config, "independent")
	if err := r.Handle(context.Background(), &request); err != nil {
		t.Fatal(err)
	}
	command := waitWorkspaceCommand(t, r, request.CommandID)
	if command.Result.State != "ready" {
		t.Fatal("model capacity blocked workspace preparation", command)
	}
	r.mu.Lock()
	active, sessions := len(r.active), len(r.sessions)
	current, _, err := r.journal.get(dispatch.CommandID)
	r.mu.Unlock()
	if err != nil || active != 1 || sessions != 1 || current.Result != nil || len(driver.History(handle.NativeID)) != before {
		t.Fatal("workspace preparation submitted model input or changed model capacity", current, err)
	}
}

func TestWorkspaceResultAndOutboxCommitTogether(t *testing.T) {
	config := testConfig(t)
	r := noEngineRuntime(t, config)
	request := workspaceRequest(config, "thread")
	command := workspaceCommand{Request: request, MessageID: "stable-workspace-result"}
	if err := r.journal.putWorkspaceCommand(command, false); err != nil {
		t.Fatal(err)
	}
	command.Result = &p.WorkspacePrepared{CommandID: request.CommandID, NodeID: request.NodeID, ProjectID: request.ProjectID, WorkspaceID: request.WorkspaceID, Repository: request.Repository, State: "ready", Cwd: "/prepared", BaseRevision: "base"}
	if _, err := r.journal.db.Exec("create trigger fail_outbox before insert on outbox begin select raise(abort,'injected outbox failure'); end"); err != nil {
		t.Fatal(err)
	}
	if err := r.journal.putWorkspaceCommand(command, true); err == nil {
		t.Fatal("injected result publication failure was ignored")
	}
	stored, _, err := r.journal.getWorkspaceCommand(request.CommandID)
	if err != nil || stored.Result != nil {
		t.Fatal("result committed without its durable outbox fact", stored, err)
	}
	frames, err := r.journal.pending()
	if err != nil || len(frames) != 0 {
		t.Fatal(frames, err)
	}
	if _, err := r.journal.db.Exec("drop trigger fail_outbox"); err != nil {
		t.Fatal(err)
	}
	if err := r.journal.putWorkspaceCommand(command, true); err != nil {
		t.Fatal(err)
	}
	if err := r.journal.putWorkspaceCommand(command, true); err != nil {
		t.Fatal("repeated result inserted another outbox fact", err)
	}
	frames, err = r.journal.pending()
	if err != nil || len(frames) != 1 {
		t.Fatal(frames, err)
	}
}
