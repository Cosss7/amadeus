package runtime

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
)

func waitProjectDirectory(t *testing.T, r *runtimeFixture, request p.PrepareProject) projectCommand {
	t.Helper()
	command, err := settleProjectCommand(r, request)
	if err != nil {
		t.Fatal(err)
	}
	return command
}

func settleProjectCommand(r *runtimeFixture, request p.PrepareProject) (projectCommand, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	if err := r.Handle(ctx, &request); err != nil {
		return projectCommand{}, err
	}
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for {
		command, exists, err := r.journal.getProjectCommand(request.CommandID)
		if err != nil {
			return command, err
		}
		if exists && command.Result != nil {
			return command, nil
		}
		select {
		case <-ticker.C:
		case <-ctx.Done():
			return command, fmt.Errorf("project command did not settle: %w", ctx.Err())
		}
	}
}

func bindFixtureProject(r *runtimeFixture, projectID, directory string) error {
	request := p.PrepareProject{
		CommandID: "fixture-project-" + projectID, NodeID: r.config.NodeID,
		ProjectID: projectID, Directory: directory,
	}
	command, err := settleProjectCommand(r, request)
	if err != nil {
		return err
	}
	if command.Result.State != "ready" {
		return fmt.Errorf("bind fixture project %s: %s", projectID, command.Result.Failure.Message)
	}
	// Simulate the App consuming the project result before any execution traffic.
	_, err = r.database.DB.Exec("delete from outbox where id=?", command.MessageID)
	return err
}

func TestPersonalDirectoryBindingAndExistingThreadAfterChange(t *testing.T) {
	config := testConfig(t)
	config.projectDirectory = ""
	r := noEngineRuntime(t, config)
	alice := p.PrepareProject{CommandID: "alice-dir", NodeID: config.NodeID, ProjectID: "alice", Directory: filepath.Join(config.Roots[0], "Alice")}
	bob := p.PrepareProject{CommandID: "bob-dir", NodeID: config.NodeID, ProjectID: "bob", Directory: filepath.Join(config.Roots[0], "Bob")}
	for _, directory := range []string{alice.Directory, bob.Directory} {
		if err := os.Mkdir(directory, 0700); err != nil {
			t.Fatal(err)
		}
	}
	first := waitProjectDirectory(t, r, alice)
	second := waitProjectDirectory(t, r, bob)
	if first.Result.State != "ready" || first.Result.Git || first.Result.Directory != alice.Directory ||
		second.Result.State != "ready" || second.Result.Directory != bob.Directory {
		t.Fatal(first.Result, second.Result)
	}
	alias := bob
	alias.CommandID, alias.Directory = "existing-alias", first.Result.Directory+string(filepath.Separator)+"."
	if got := waitProjectDirectory(t, r, alias).Result; got.State != "failed" || !strings.Contains(got.Failure.Message, "另一个项目") {
		t.Fatal(got)
	}
	outside := alice
	outside.CommandID, outside.Directory = "outside-root", t.TempDir()
	if got := waitProjectDirectory(t, r, outside).Result; got.State != "failed" || !strings.Contains(got.Failure.Message, "允许的范围") {
		t.Fatal(got)
	}
	prepare := p.PrepareWorkspace{CommandID: "first-thread", NodeID: config.NodeID, ProjectID: alice.ProjectID, WorkspaceID: "first-workspace", ThreadID: "thread-1", Repository: first.Result.Directory}
	if err := r.Handle(context.Background(), &prepare); err != nil {
		t.Fatal(err)
	}
	thread := waitWorkspaceCommand(t, r, prepare.CommandID).Result
	if thread.State != "ready" || !thread.NonGit || thread.Cwd != filepath.Join(first.Result.Directory, prepare.ThreadID) {
		t.Fatal(thread)
	}
	marker := filepath.Join(thread.Cwd, "worker.txt")
	if err := os.WriteFile(marker, []byte("first workspace"), 0600); err != nil {
		t.Fatal(err)
	}
	moved := alice
	moved.CommandID, moved.Directory = "alice-moved", filepath.Join(config.Roots[0], "New setting")
	if err := os.Mkdir(moved.Directory, 0700); err != nil {
		t.Fatal(err)
	}
	if got := waitProjectDirectory(t, r, moved).Result; got.State != "ready" {
		t.Fatal(got)
	}
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	r = testRuntime(t, config)
	defer r.Close()
	// A later dispatch still uses the old bound project directory and reads the
	// existing workspace resource, even though new Threads use the new path.
	dispatch := testDispatch(config)
	dispatch.Execution.ProjectID = alice.ProjectID
	dispatch.Config.Cwd = first.Result.Directory
	dispatch.Workspace = &p.WorkspaceRequest{ID: prepare.WorkspaceID}
	if err := r.Handle(context.Background(), &dispatch); err != nil {
		t.Fatal(err)
	}
	finished := waitRecord(t, r, func(rec record) bool { return rec.Result != nil })
	if finished.Result.State != p.Completed || finished.Result.Delivery == nil || !finished.Result.Delivery.NonGit ||
		finished.Result.Delivery.Cwd != thread.Cwd || finished.Result.Delivery.BaseRevision != "" {
		t.Fatal(finished.Result)
	}
	if contents, err := os.ReadFile(marker); err != nil || string(contents) != "first workspace" {
		t.Fatal(string(contents), err)
	}
	newThread := prepare
	newThread.CommandID, newThread.WorkspaceID, newThread.ThreadID, newThread.Repository = "next-thread", "next-workspace", "thread-2", moved.Directory
	if err := r.Handle(context.Background(), &newThread); err != nil {
		t.Fatal(err)
	}
	if got := waitWorkspaceCommand(t, r, newThread.CommandID).Result; got.State != "ready" || got.Cwd != filepath.Join(moved.Directory, newThread.ThreadID) {
		t.Fatal(got)
	}
}

func TestLocalDirectoryPreparationReplaysPendingCommandAndRejectsChanges(t *testing.T) {
	config := testConfig(t)
	config.projectDirectory = ""
	r := noEngineRuntime(t, config)
	target := filepath.Join(config.Roots[0], "repository")
	request := p.PrepareProject{CommandID: "check-local-directory", NodeID: config.NodeID, ProjectID: "project", Directory: target}

	missing := request
	missing.CommandID = "missing-directory"
	if got := waitProjectDirectory(t, r, missing).Result; got.State != "failed" || !strings.Contains(got.Failure.Message, "已经存在") {
		t.Fatal(got)
	}
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		t.Fatal("preparing a missing project directory created it", err)
	}
	if err := os.Mkdir(target, 0700); err != nil {
		t.Fatal(err)
	}
	gitFixture(t, target)
	reserved := projectCommand{Request: request, MessageID: "reserved-project-result"}
	if err := r.journal.putProjectCommand(reserved); err != nil {
		t.Fatal(err)
	}
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	r = noEngineRuntime(t, config)
	got := waitProjectDirectory(t, r, request)
	if got.Result.State != "ready" || !got.Result.Git || got.Result.Directory != target || got.MessageID != reserved.MessageID {
		t.Fatal(got)
	}
	if got := waitProjectDirectory(t, r, request); got.MessageID != reserved.MessageID {
		t.Fatal("replay changed the result identity", got)
	}
	conflict := request
	conflict.Directory = config.Roots[0]
	if err := r.Handle(context.Background(), &conflict); !errors.Is(err, engine.ErrConflict) {
		t.Fatal("accepted changes to a known command", err)
	}
	bindings, err := r.journal.projectDirectories(request.ProjectID)
	if err != nil || len(bindings) != 1 || bindings[0].directory != target || !bindings[0].git {
		t.Fatal(bindings, err)
	}
}
