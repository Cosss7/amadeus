package runtime

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/workspace"
)

func waitProjectDirectory(t *testing.T, r *Runtime, request p.PrepareProject) projectCommand {
	t.Helper()
	if err := r.Handle(context.Background(), &request); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(6 * time.Second)
	for {
		command, exists, err := r.journal.getProjectCommand(request.CommandID)
		if err != nil {
			t.Fatal(err)
		}
		if exists && command.Result != nil {
			return command
		}
		if time.Now().After(deadline) {
			t.Fatalf("project command did not settle: %+v", command)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestPersonalDirectoryBindingAndExistingThreadAfterChange(t *testing.T) {
	config := testConfig(t)
	config.Projects = nil
	r := noEngineRuntime(t, config)
	alice := p.PrepareProject{CommandID: "alice-dir", NodeID: config.NodeID, ProjectID: "alice", ProjectName: "Same project name"}
	bob := p.PrepareProject{CommandID: "bob-dir", NodeID: config.NodeID, ProjectID: "bob", ProjectName: alice.ProjectName}
	first := waitProjectDirectory(t, r, alice)
	second := waitProjectDirectory(t, r, bob)
	if first.Result.State != "ready" || first.Result.Git || filepath.Base(first.Result.Directory) != alice.ProjectName ||
		second.Result.State != "ready" || first.Result.Directory == second.Result.Directory {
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

func TestClonePreservesTargetAndRecoversPromotion(t *testing.T) {
	config := testConfig(t)
	config.Projects = nil
	remote := t.TempDir()
	gitFixture(t, remote)
	r := noEngineRuntime(t, config)
	target := filepath.Join(config.Roots[0], "destination")
	if err := os.Mkdir(target, 0700); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(target, "keep.txt")
	if err := os.WriteFile(marker, []byte("do not overwrite"), 0600); err != nil {
		t.Fatal(err)
	}
	request := p.PrepareProject{CommandID: "clone", NodeID: config.NodeID, ProjectID: "project", ProjectName: "Destination", Directory: target, RemoteURL: remote}
	if got := waitProjectDirectory(t, r, request).Result; got.State != "failed" || !strings.Contains(got.Failure.Message, "空目录") {
		t.Fatal(got)
	}
	if contents, err := os.ReadFile(marker); err != nil || string(contents) != "do not overwrite" {
		t.Fatal(string(contents), err)
	}
	if err := os.Remove(marker); err != nil {
		t.Fatal(err)
	}
	request.CommandID = "clone-retry"
	fingerprint, err := p.Encode("command", request)
	if err != nil {
		t.Fatal(err)
	}
	git := workspace.Git(config.GitBin)
	ctx := context.Background()
	stage := workspace.CloneStage(target, "preparing")
	// Reproduce a crash between successful promotion and outbox publication.
	reserved := projectCommand{Request: request, Fingerprint: string(fingerprint), MessageID: "reserved-clone-result", Directory: target, CloneStage: stage}
	if err := r.journal.putProjectCommand(reserved); err != nil {
		t.Fatal(err)
	}
	if err := git.CloneProject(ctx, config.Roots[0], target, remote, stage); err != nil {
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
	if _, err := os.Stat(filepath.Join(target, "main.txt")); err != nil {
		t.Fatal(err)
	}
	if got := waitProjectDirectory(t, r, request); got.MessageID != reserved.MessageID {
		t.Fatal("replay changed the result identity", got)
	}
	conflict := request
	conflict.Directory = filepath.Join(config.Roots[0], "different")
	if err := r.Handle(ctx, &conflict); !errors.Is(err, engine.ErrConflict) {
		t.Fatal("accepted changes to a known command", err)
	}
	bindings, err := r.journal.projectDirectories(request.ProjectID)
	if err != nil || len(bindings) != 1 || bindings[0].directory != target {
		t.Fatal(bindings, err)
	}
}
