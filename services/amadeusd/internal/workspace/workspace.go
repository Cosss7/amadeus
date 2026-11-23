// Package workspace owns local project directories, task workspaces, and delivery snapshots.
package workspace

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

type Resource struct {
	Key          string `json:"key"`
	ID           string `json:"id"`
	ProjectID    string `json:"projectId"`
	Repository   string `json:"repository"`
	Cwd          string `json:"cwd"`
	BaseRevision string `json:"baseRevision"`
	ThreadID     string `json:"threadId,omitempty"`
	NonGit       bool   `json:"nonGit,omitempty"`
	Ready        bool   `json:"ready"`
}

// Git is the configured executable for worktree and delivery operations.
type Git string

func Key(projectID, id string) string {
	digest := sha256.Sum256([]byte(projectID + "\x00" + id))
	return hex.EncodeToString(digest[:])
}

func canonical(path string) (string, error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	return filepath.EvalSymlinks(absolute)
}

func samePath(a, b string) bool {
	if filepath.Separator == '\\' {
		return strings.EqualFold(filepath.Clean(a), filepath.Clean(b))
	}
	return filepath.Clean(a) == filepath.Clean(b)
}

func (g Git) run(ctx context.Context, cwd string, env []string, limit int, args ...string) ([]byte, error) {
	return g.runInput(ctx, cwd, env, limit, nil, args...)
}

func (g Git) runInput(ctx context.Context, cwd string, env []string, limit int, input []byte, args ...string) ([]byte, error) {
	callCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	executable := string(g)
	if executable == "" {
		executable = "git"
	}
	command := exec.CommandContext(callCtx, executable, append([]string{"-c", "core.longpaths=true", "-C", cwd}, args...)...)
	if input != nil {
		command.Stdin = bytes.NewReader(input)
	}
	for _, entry := range os.Environ() {
		key, _, _ := strings.Cut(entry, "=")
		if key != "GIT_INDEX_FILE" && key != "GIT_DIR" && key != "GIT_WORK_TREE" {
			command.Env = append(command.Env, entry)
		}
	}
	command.Env = append(command.Env, "GIT_TERMINAL_PROMPT=0")
	command.Env = append(command.Env, env...)
	var output, diagnostic bytes.Buffer
	command.Stdout = &boundedWriter{target: &output, limit: limit}
	command.Stderr = &boundedWriter{target: &diagnostic, limit: 8192}
	if err := command.Run(); err != nil {
		return nil, fmt.Errorf("%s %s: %w: %s", executable, strings.Join(args, " "), err, diagnostic.String())
	}
	return output.Bytes(), nil
}

type boundedWriter struct {
	target *bytes.Buffer
	limit  int
}

func (w *boundedWriter) Write(data []byte) (int, error) {
	if len(data)+w.target.Len() > w.limit {
		return 0, fmt.Errorf("output exceeds %d bytes", w.limit)
	}
	return w.target.Write(data)
}

// Plan checks the repository and reserves a path without modifying the repository.
// The caller must durably save the result before Ensure creates the worktree.
func (g Git) Plan(ctx context.Context, repository, projectID, id string) (Resource, error) {
	r := Resource{ID: id, ProjectID: projectID, Key: Key(projectID, id)}
	var err error
	r.Repository, err = canonical(repository)
	if err != nil {
		return r, preparationError("仓库无法访问，请检查执行机器上的仓库目录和访问权限", err)
	}
	prefix, err := g.run(ctx, r.Repository, nil, 8192, "rev-parse", "--show-prefix")
	if err != nil {
		return r, preparationError("无法确认 Git 仓库，请检查项目目录及执行节点的 Git 环境", err)
	}
	if strings.TrimSpace(string(prefix)) != "" {
		return r, preparationError("项目目录不是 Git 仓库根目录，请选择仓库根目录", fmt.Errorf("task workspace requires a Git repository root"))
	}
	base, err := g.run(ctx, r.Repository, nil, 128, "rev-parse", "HEAD")
	if err != nil {
		return r, preparationError("无法读取仓库的当前提交，请检查是否已完成首次提交", err)
	}
	r.BaseRevision = strings.TrimSpace(string(base))
	r.Cwd = filepath.Join(r.Repository, ".amadeus", "worktrees", r.Key)
	if _, err := os.Lstat(r.Cwd); err == nil {
		return r, preparationError("工作区目录已存在但缺少对应记录，请检查该目录后重试", fmt.Errorf("workspace path already exists without its resource record; refusing to overwrite it"))
	} else if !os.IsNotExist(err) {
		return r, preparationError("无法检查工作区目录，请核对目录及访问权限", err)
	}
	return r, nil
}

func PlanDirectory(repository, projectID, id, threadID string) (Resource, error) {
	r := Resource{ID: id, ProjectID: projectID, Key: Key(projectID, id), ThreadID: threadID, NonGit: true}
	if !filepath.IsLocal(threadID) || threadID != filepath.Base(threadID) || threadID == "." {
		return r, preparationError("Thread 工作目录名称无效", nil)
	}
	var err error
	r.Repository, err = canonical(repository)
	if err != nil {
		return r, preparationError("项目工作目录无法访问，请检查目录及访问权限", err)
	}
	r.Cwd = filepath.Join(r.Repository, threadID)
	if _, err := os.Lstat(r.Cwd); err == nil {
		return r, preparationError("Thread 工作目录已存在但缺少对应记录，请检查后重试", nil)
	} else if !os.IsNotExist(err) {
		return r, preparationError("无法检查 Thread 工作目录，请检查目录及访问权限", err)
	}
	return r, nil
}

// Ensure creates a reserved worktree or verifies the exact existing resource.
func (g Git) Ensure(ctx context.Context, r Resource, repository string) (Resource, error) {
	repo, err := canonical(repository)
	if err != nil {
		return r, preparationError("仓库无法访问，请检查执行机器上的仓库目录和访问权限", err)
	}
	if !samePath(repo, r.Repository) || r.Key != Key(r.ProjectID, r.ID) {
		return r, preparationError("已有工作区绑定了其他仓库，请恢复原仓库配置", fmt.Errorf("task workspace is bound to a different repository"))
	}
	if r.NonGit {
		return ensureDirectory(r, repo)
	}
	if !samePath(r.Cwd, filepath.Join(repo, ".amadeus", "worktrees", r.Key)) {
		return r, preparationError("已有工作区路径无效，请恢复原目录", nil)
	}
	if err := safeDirectory(repo, filepath.Join(repo, ".amadeus", "worktrees")); err != nil {
		return r, preparationError("工作区目录无法创建或路径已重定向，请检查目录及写入权限", err)
	}
	if _, err := os.Lstat(r.Cwd); os.IsNotExist(err) {
		if r.Ready {
			return r, preparationError("已有工作区目录已丢失，请检查并恢复原目录", fmt.Errorf("recorded task workspace is missing; refusing to replace previous work"))
		}
		if _, err = g.run(ctx, repo, nil, 8192, "worktree", "add", "--detach", r.Cwd, r.BaseRevision); err != nil {
			return r, preparationError("无法创建工作区，请检查仓库、目录写入权限和 Git 状态后重试", err)
		}
	} else if err != nil {
		return r, preparationError("无法访问已有工作区，请检查目录及访问权限", err)
	}
	actual, err := canonical(r.Cwd)
	if err != nil || !samePath(actual, r.Cwd) {
		if err == nil {
			err = fmt.Errorf("task workspace path was redirected")
		}
		return r, preparationError("已有工作区路径无法访问或已重定向，请恢复原目录", err)
	}
	prefix, err := g.run(ctx, r.Cwd, nil, 8192, "rev-parse", "--show-prefix")
	if err != nil {
		return r, preparationError("无法读取已有 Git 工作区，请检查原目录及 Git 状态", err)
	}
	if strings.TrimSpace(string(prefix)) != "" {
		return r, preparationError("已有目录不是记录的 Git 工作区，请恢复原目录", fmt.Errorf("task workspace is not the recorded Git worktree"))
	}
	common, err := g.run(ctx, r.Cwd, nil, 8192, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if err != nil {
		return r, preparationError("无法核实已有工作区的仓库归属，请检查原目录及 Git 状态", err)
	}
	original, err := g.run(ctx, repo, nil, 8192, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if err != nil {
		return r, preparationError("无法核实项目仓库，请检查仓库目录及 Git 状态", err)
	}
	if !samePath(strings.TrimSpace(string(common)), strings.TrimSpace(string(original))) {
		return r, preparationError("已有工作区属于其他 Git 仓库，请恢复原目录", fmt.Errorf("workspace belongs to a different Git repository"))
	}
	r.Ready = true
	return r, nil
}

func ensureDirectory(r Resource, root string) (Resource, error) {
	if !filepath.IsLocal(r.ThreadID) || r.ThreadID != filepath.Base(r.ThreadID) || r.ThreadID == "." || !samePath(r.Cwd, filepath.Join(root, r.ThreadID)) {
		return r, preparationError("已有工作区路径无效，请恢复原目录", nil)
	}
	info, err := os.Lstat(r.Cwd)
	if os.IsNotExist(err) && !r.Ready {
		err = os.Mkdir(r.Cwd, 0700)
		if err == nil {
			info, err = os.Lstat(r.Cwd)
		}
	}
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return r, preparationError("Thread 工作目录无法访问或已被重定向，请检查并恢复原目录", err)
	}
	actual, err := canonical(r.Cwd)
	if err != nil || !samePath(actual, r.Cwd) {
		return r, preparationError("Thread 工作目录无法访问或已被重定向，请检查并恢复原目录", err)
	}
	r.Ready = true
	return r, nil
}

// safeDirectory creates directories without following symlink components.
func safeDirectory(root, path string) error {
	rel, err := filepath.Rel(root, path)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return fmt.Errorf("directory escapes task workspace")
	}
	current := root
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		if part == "." {
			continue
		}
		current = filepath.Join(current, part)
		info, err := os.Lstat(current)
		if os.IsNotExist(err) {
			if err = os.Mkdir(current, 0700); err != nil && !os.IsExist(err) {
				return err
			}
			info, err = os.Lstat(current)
		}
		if err != nil {
			return err
		}
		if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("directory contains a symlink or non-directory: %s", current)
		}
		resolved, err := canonical(current)
		if err != nil || !samePath(resolved, current) {
			return fmt.Errorf("directory was redirected: %s", current)
		}
	}
	return nil
}

func OutputDir(r Resource, runID string) (string, error) {
	path := filepath.Join(r.Cwd, ".amadeus", "deliveries", Key(r.ProjectID, runID))
	return path, safeDirectory(r.Cwd, path)
}

func (g Git) Snapshot(ctx context.Context, r Resource, runID string) *p.Delivery {
	d := &p.Delivery{WorkspaceID: r.ID, Repository: r.Repository, Cwd: r.Cwd, BaseRevision: r.BaseRevision, NonGit: r.NonGit, Artifacts: []p.DeliveryArtifact{}}
	problems := []string{}
	if _, err := g.Ensure(ctx, r, r.Repository); err != nil {
		d.Diagnostic = err.Error()
		return d
	}
	path, err := OutputDir(r, runID)
	if err != nil {
		d.Diagnostic = err.Error()
		return d
	}
	if !r.NonGit {
		diff, err := g.snapshotDiff(ctx, r)
		if err != nil {
			problems = append(problems, "无法保存完整 diff："+err.Error())
		} else if !utf8.Valid(diff) {
			problems = append(problems, "diff 包含无法以 UTF-8 展示的路径或内容")
		} else {
			d.Diff = string(diff)
		}
	}
	entries, err := os.ReadDir(path)
	if err != nil {
		problems = append(problems, err.Error())
	} else {
		for index, entry := range entries {
			if strings.HasPrefix(entry.Name(), ".index-") {
				continue
			}
			if index >= 16 {
				problems = append(problems, "交付文件超过 16 个，额外文件未收录")
				break
			}
			artifact, err := readArtifact(path, entry)
			if err != nil {
				problems = append(problems, entry.Name()+"："+err.Error())
				continue
			}
			if len(d.Diff)+artifactBytes(d.Artifacts)+len(artifact.Data) > p.MaxDeliveryBytes {
				problems = append(problems, entry.Name()+"：交付总大小超过 2 MiB，文件未收录")
				continue
			}
			d.Artifacts = append(d.Artifacts, artifact)
		}
	}
	d.Diagnostic = strings.Join(problems, "\n")
	return d
}

func artifactBytes(artifacts []p.DeliveryArtifact) int {
	total := 0
	for _, a := range artifacts {
		total += len(a.Data)
	}
	return total
}

func (g Git) snapshotDiff(ctx context.Context, r Resource) ([]byte, error) {
	indexDirectory := filepath.Join(r.Repository, ".amadeus", "indexes")
	if err := safeDirectory(r.Repository, indexDirectory); err != nil {
		return nil, err
	}
	index, err := os.CreateTemp(indexDirectory, ".index-")
	if err != nil {
		return nil, err
	}
	indexPath := index.Name()
	index.Close()
	os.Remove(indexPath)
	defer os.Remove(indexPath)
	defer os.Remove(indexPath + ".lock")
	env := []string{"GIT_INDEX_FILE=" + indexPath}
	if _, err = g.run(ctx, r.Cwd, env, 8192, "read-tree", "HEAD"); err != nil {
		return nil, err
	}
	paths, err := g.run(ctx, r.Cwd, env, 8<<20, "ls-files", "--cached", "--others", "--exclude-standard", "-z")
	if err != nil {
		return nil, err
	}
	var selected bytes.Buffer
	for _, path := range bytes.Split(paths, []byte{0}) {
		if len(path) == 0 || bytes.Equal(path, []byte(".amadeus")) || bytes.HasPrefix(path, []byte(".amadeus/")) {
			continue
		}
		selected.Write(path)
		selected.WriteByte(0)
	}
	if selected.Len() > 0 {
		if _, err = g.runInput(ctx, r.Cwd, env, 8192, selected.Bytes(), "--literal-pathspecs", "add", "--all", "--pathspec-from-file=-", "--pathspec-file-nul"); err != nil {
			return nil, err
		}
	}
	return g.run(ctx, r.Cwd, env, p.MaxDeliveryBytes, "diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", r.BaseRevision, "--", ".", ":(exclude,glob,top).amadeus/**")
}

func readArtifact(directory string, entry os.DirEntry) (p.DeliveryArtifact, error) {
	a := p.DeliveryArtifact{Name: entry.Name()}
	if len(a.Name) > 128 || strings.ContainsAny(a.Name, "/\\\x00\n\r") {
		return a, fmt.Errorf("invalid file name")
	}
	if entry.Type()&os.ModeSymlink != 0 || entry.IsDir() {
		return a, fmt.Errorf("links and directories cannot be delivered")
	}
	path := filepath.Join(directory, a.Name)
	resolved, err := canonical(path)
	if err != nil || !samePath(path, resolved) {
		return a, fmt.Errorf("file path was redirected")
	}
	file, err := os.Open(path)
	if err != nil {
		return a, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return a, fmt.Errorf("not a regular file")
	}
	a.Data, err = io.ReadAll(io.LimitReader(file, p.MaxDeliveryBytes+1))
	if err != nil {
		return a, err
	}
	if len(a.Data) > p.MaxDeliveryBytes {
		return a, fmt.Errorf("file exceeds 2 MiB")
	}
	switch strings.ToLower(filepath.Ext(a.Name)) {
	case ".txt", ".log", ".md", ".json":
		if !utf8.Valid(a.Data) {
			return a, fmt.Errorf("text is not UTF-8")
		}
		a.MediaType = "text/plain"
	case ".png", ".jpg", ".jpeg":
		config, format, err := image.DecodeConfig(bytes.NewReader(a.Data))
		if err != nil {
			return a, fmt.Errorf("invalid image: %w", err)
		}
		if config.Width > 32768 || config.Height > 32768 {
			return a, fmt.Errorf("image dimensions exceed 32768 pixels")
		}
		if strings.ToLower(filepath.Ext(a.Name)) == ".png" && format == "png" {
			a.MediaType = "image/png"
		} else if strings.ToLower(filepath.Ext(a.Name)) != ".png" && format == "jpeg" {
			a.MediaType = "image/jpeg"
		} else {
			return a, fmt.Errorf("image format does not match extension")
		}
	default:
		return a, fmt.Errorf("supported files are UTF-8 txt/log/md/json, png and jpeg")
	}
	return a, nil
}
