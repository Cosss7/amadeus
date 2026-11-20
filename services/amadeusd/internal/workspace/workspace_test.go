package workspace

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/color"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

var fixtureGit = Git(os.Getenv("AMADEUS_GIT_BIN"))

func testRepository(t *testing.T) string {
	t.Helper()
	path := t.TempDir()
	for _, args := range [][]string{{"init", "-q"}, {"config", "user.name", "Amadeus Test"}, {"config", "user.email", "amadeus-test@example.invalid"}} {
		if _, err := fixtureGit.run(context.Background(), path, nil, 8192, args...); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(path, "main.txt"), []byte("original\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(path, ".gitignore"), []byte(".amadeus/\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(path, "remove.txt"), []byte("removed baseline\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := fixtureGit.run(context.Background(), path, nil, 8192, "add", "main.txt", ".gitignore", "remove.txt"); err != nil {
		t.Fatal(err)
	}
	if _, err := fixtureGit.run(context.Background(), path, nil, 8192, "commit", "-qm", "Initial test fixture"); err != nil {
		t.Fatal(err)
	}
	return path
}

func materialize(t *testing.T, repo, project, id string) Resource {
	t.Helper()
	r, err := fixtureGit.Plan(context.Background(), repo, project, id)
	if err != nil {
		t.Fatal(err)
	}
	r, err = fixtureGit.Ensure(context.Background(), r, repo)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func write(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestPreparationErrorsKeepGitCauseAndUsefulUserMessage(t *testing.T) {
	repo := t.TempDir()
	if _, err := fixtureGit.run(context.Background(), repo, nil, 8192, "init", "-q"); err != nil {
		t.Fatal(err)
	}
	_, err := fixtureGit.Plan(context.Background(), repo, "project", "thread")
	var preparation *PreparationError
	var exit *exec.ExitError
	if !errors.As(err, &preparation) || !errors.As(err, &exit) || !strings.Contains(UserMessage(err), "首次提交") || !strings.Contains(err.Error(), "rev-parse HEAD") {
		t.Fatal("preparation did not retain the original Git error and its user reason", err)
	}
	_, err = fixtureGit.Plan(context.Background(), filepath.Join(repo, "missing"), "project", "thread")
	if !errors.Is(err, os.ErrNotExist) || !strings.Contains(UserMessage(err), "无法访问") {
		t.Fatal("repository access error lost its cause or reason", err)
	}
}

func TestWorktreeSnapshotsKeepChangesAcrossAttempts(t *testing.T) {
	ctx := context.Background()
	repo := testRepository(t)
	r := materialize(t, repo, "project", "task")
	output, err := OutputDir(r, "first")
	if err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(r.Cwd, "main.txt"), "first revision\n")
	write(t, filepath.Join(r.Cwd, "added.txt"), "new file\n")
	write(t, filepath.Join(r.Cwd, "literal [review].txt"), "literal filename\n")
	if err := os.Remove(filepath.Join(r.Cwd, "remove.txt")); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(output, "validation.txt"), "command: test\nexit: 0\n")
	var picture bytes.Buffer
	bitmap := image.NewRGBA(image.Rect(0, 0, 3, 2))
	bitmap.Set(1, 1, color.RGBA{R: 255, A: 255})
	if err := png.Encode(&picture, bitmap); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(output, "desktop.png"), picture.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	first := fixtureGit.Snapshot(ctx, r, "first")
	if first.Diagnostic != "" || !strings.Contains(first.Diff, "+first revision") || !strings.Contains(first.Diff, "+new file") || !strings.Contains(first.Diff, "+literal filename") || !strings.Contains(first.Diff, "-removed baseline") || strings.Contains(first.Diff, ".amadeus/") || len(first.Artifacts) != 2 {
		t.Fatalf("bad first snapshot: %+v", first)
	}
	if err := first.Validate(); err != nil {
		t.Fatal(err)
	}
	// A worker may make its own commit; the delivery must still use initial BASE.
	if _, err := fixtureGit.run(ctx, r.Cwd, nil, 8192, "add", "main.txt", "added.txt"); err != nil {
		t.Fatal(err)
	}
	if _, err := fixtureGit.run(ctx, r.Cwd, nil, 8192, "commit", "-qm", "Keep first task revision"); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(r.Cwd, "main.txt"), "second revision\n")
	if _, err := fixtureGit.Ensure(ctx, r, repo); err != nil {
		t.Fatal(err)
	}
	second := fixtureGit.Snapshot(ctx, r, "second")
	if second.Diagnostic != "" || !strings.Contains(second.Diff, "+second revision") || !strings.Contains(second.Diff, "+new file") {
		t.Fatalf("bad cumulative diff: %+v", second)
	}
	if !strings.Contains(first.Diff, "+first revision") || strings.Contains(first.Diff, "+second revision") {
		t.Fatal("new attempt changed prior snapshot")
	}
	if original, err := os.ReadFile(filepath.Join(repo, "main.txt")); err != nil || string(original) != "original\n" {
		t.Fatal("worker changed source checkout", string(original), err)
	}
	other := materialize(t, repo, "another-project", "task")
	if other.Cwd == r.Cwd {
		t.Fatal("workspace identity is not project isolated")
	}
}

func TestWorkspaceRejectsMissingRecordRebindingAndLostDirectory(t *testing.T) {
	ctx := context.Background()
	repo := testRepository(t)
	r := materialize(t, repo, "project", "task")
	if _, err := fixtureGit.Plan(ctx, repo, "project", "task"); err == nil {
		t.Fatal("unrecorded existing directory was adopted")
	}
	other := testRepository(t)
	if _, err := fixtureGit.Ensure(ctx, r, other); err == nil {
		t.Fatal("workspace repository binding was changed")
	}
	// Moving this exact test worktree simulates removal without deleting any user data.
	moved := r.Cwd + "-moved"
	if err := os.Rename(r.Cwd, moved); err != nil {
		t.Fatal(err)
	}
	if _, err := fixtureGit.Ensure(ctx, r, repo); err == nil {
		t.Fatal("missing previous work was replaced")
	}
}

func TestArtifactsRejectUnsupportedImagesEscapesAndSizeOverflow(t *testing.T) {
	repo := testRepository(t)
	r := materialize(t, repo, "project", "task")
	output, err := OutputDir(r, "run")
	if err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(output, "desktop.png"), "this is not a PNG")
	write(t, filepath.Join(output, "too-large.txt"), strings.Repeat("x", p.MaxDeliveryBytes+1))
	write(t, filepath.Join(output, "validation.txt"), "successful verification")
	outside := filepath.Join(repo, "private.txt")
	write(t, outside, "not delivered")
	linkErr := os.Symlink(outside, filepath.Join(output, "linked.txt"))
	delivery := fixtureGit.Snapshot(context.Background(), r, "run")
	if !strings.Contains(delivery.Diagnostic, "invalid image") || !strings.Contains(delivery.Diagnostic, "exceeds 2 MiB") {
		t.Fatalf("missing diagnostic: %s", delivery.Diagnostic)
	}
	if linkErr == nil && !strings.Contains(delivery.Diagnostic, "links") {
		t.Fatal("symlink was accepted")
	}
	if len(delivery.Artifacts) != 1 || delivery.Artifacts[0].Name != "validation.txt" {
		t.Fatalf("unsafe or oversized artifact was captured: %+v", delivery.Artifacts)
	}
}
