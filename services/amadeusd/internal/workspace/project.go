package workspace

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unicode"
)

// ProjectPath resolves existing components before checking the node's allowed
// roots. Missing components are kept for later creation under the resolved root.
func ProjectPath(roots []string, path string) (string, string, error) {
	if !filepath.IsAbs(path) {
		return "", "", preparationError("项目工作目录必须使用节点上的绝对路径", fmt.Errorf("invalid project directory"))
	}
	resolved := filepath.Clean(path)
	var missing []string
	for {
		actual, err := canonical(resolved)
		if err == nil {
			resolved = filepath.Join(append([]string{actual}, missing...)...)
			break
		}
		if !os.IsNotExist(err) {
			return "", "", preparationError("项目工作目录无法访问，请检查目录及访问权限", err)
		}
		// A dangling link is not a missing directory that the node can create.
		if _, err := os.Lstat(resolved); !os.IsNotExist(err) {
			return "", "", preparationError("项目工作目录含失效链接，请检查路径后重试", fmt.Errorf("broken directory link"))
		}
		parent, name := filepath.Dir(resolved), filepath.Base(resolved)
		if parent == resolved || !filepath.IsLocal(name) {
			return "", "", preparationError("项目工作目录无效，请选择服务器节点上的有效目录", fmt.Errorf("invalid project directory component"))
		}
		missing = append([]string{name}, missing...)
		resolved = parent
	}
	for _, root := range roots {
		rel, err := filepath.Rel(root, resolved)
		if err == nil && (rel == "." || filepath.IsLocal(rel)) {
			return resolved, root, nil
		}
	}
	return "", "", preparationError("项目工作目录不在节点允许的范围内，请检查本机目录配置", fmt.Errorf("project directory outside local roots"))
}

func SameDirectory(a, b string) bool {
	first, firstErr := os.Stat(a)
	second, secondErr := os.Stat(b)
	if firstErr == nil && secondErr == nil {
		return os.SameFile(first, second)
	}
	return samePath(a, b)
}

func DefaultProjectName(projectName string) string {
	name := strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || strings.ContainsRune(`\/:*?"<>|`, r) {
			return '-'
		}
		return r
	}, projectName)
	name = strings.Trim(name, " .")
	if name == "" || !filepath.IsLocal(name) {
		return "project"
	}
	// Leave room for the conflict suffix and filesystem byte limits.
	if len(name) > 100 {
		for index := range name {
			if index+4 > 100 {
				name = strings.TrimRight(name[:index], " .")
				break
			}
		}
	}
	return name
}

// ProjectDirectory checks a local repository or creates an ordinary project
// directory. Long-lived authorization belongs to the caller's journal.
func (g Git) ProjectDirectory(ctx context.Context, root, directory string, mustExist, requireGit bool) (bool, error) {
	if mustExist {
		info, err := os.Lstat(directory)
		if err != nil || !info.IsDir() {
			return false, preparationError("请选择执行节点上已经存在的项目目录", err)
		}
		actual, err := canonical(directory)
		if err != nil || !samePath(actual, directory) {
			return false, preparationError("项目工作目录已重定向，请重新选择目录", err)
		}
	} else if err := safeDirectory(root, directory); err != nil {
		return false, preparationError("项目工作目录无法创建，请检查目录及写入权限", err)
	}
	return g.projectRepository(ctx, directory, requireGit)
}

func (g Git) projectRepository(ctx context.Context, directory string, required bool) (bool, error) {
	if _, err := os.Lstat(filepath.Join(directory, ".git")); os.IsNotExist(err) {
		if required {
			return false, preparationError("请选择一个已有 Git 仓库的根目录", nil)
		}
		return false, nil
	} else if err != nil {
		return false, preparationError("无法检查 Git 仓库，请检查目录及访问权限", err)
	}
	prefix, err := g.run(ctx, directory, nil, 8192, "rev-parse", "--show-prefix")
	if err != nil || strings.TrimSpace(string(prefix)) != "" {
		return false, preparationError("无法确认 Git 仓库，请选择可访问的仓库根目录", err)
	}
	return true, nil
}

func CloneStage(directory, id string) string {
	return filepath.Join(filepath.Dir(directory), ".amadeus-clone-"+id)
}

// CloneProject builds and publishes a checkout through the reserved staging
// directory. The caller saves the staging path before the first call.
func (g Git) CloneProject(ctx context.Context, root, directory, remote, stage string) error {
	parent := filepath.Dir(directory)
	if SameDirectory(root, directory) || !validCloneStage(directory, stage) {
		return preparationError("请选择节点允许范围内的子目录作为克隆目录", nil)
	}
	if err := safeDirectory(root, parent); err != nil {
		return preparationError("无法创建克隆目录，请检查本机目录及写入权限", err)
	}
	if cloneMarkerMatches(directory, stage) {
		return nil // Promotion succeeded before the local result was committed.
	}
	if err := emptyCloneTarget(directory); err != nil {
		return err
	}
	if err := claimCloneStage(root, stage); err != nil {
		return preparationError("无法使用临时克隆目录，请检查本机目录及写入权限", err)
	}
	checkout := filepath.Join(stage, "checkout")
	if !cloneMarkerMatches(checkout, stage) {
		// An interrupted Git process may have left an incomplete private checkout.
		if err := os.RemoveAll(checkout); err != nil {
			return preparationError("无法清理临时克隆目录，请检查本机目录及写入权限", err)
		}
		_, err := g.run(ctx, stage, []string{"GIT_ALLOW_PROTOCOL=file:http:https:ssh:git"}, 8192,
			"clone", "--no-local", "--no-recurse-submodules", "--", remote, checkout)
		if err != nil {
			return preparationError("克隆失败，请检查远程地址、节点凭据和网络后重试", nil)
		}
		if err := writeCloneMarker(filepath.Join(checkout, ".git", "amadeus-clone"), stage); err != nil {
			return preparationError("无法记录克隆进度，请检查节点目录及写入权限", err)
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := emptyCloneTarget(directory); err != nil {
		return err
	}
	if err := publishCloneDirectory(checkout, directory); err != nil {
		return preparationError("无法放置已克隆的仓库，请检查目标目录后重试", err)
	}
	return nil
}

func validCloneStage(directory, stage string) bool {
	return !samePath(directory, stage) && samePath(filepath.Dir(stage), filepath.Dir(directory)) &&
		strings.HasPrefix(filepath.Base(stage), ".amadeus-clone-")
}

func claimCloneStage(root, stage string) error {
	if err := safeDirectory(root, stage); err != nil {
		return err
	}
	marker := filepath.Join(stage, "reservation")
	if markerMatches(marker, stage) {
		return nil
	}
	entries, err := os.ReadDir(stage)
	if err != nil {
		return err
	}
	if len(entries) != 0 {
		return fmt.Errorf("existing staging directory has no matching reservation")
	}
	return writeCloneMarker(marker, stage)
}

func cloneMarkerMatches(checkout, stage string) bool {
	actual, err := canonical(checkout)
	return err == nil && samePath(actual, checkout) &&
		markerMatches(filepath.Join(checkout, ".git", "amadeus-clone"), stage)
}

func markerMatches(path, stage string) bool {
	expected := filepath.Base(stage)
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() != int64(len(expected)) {
		return false
	}
	marker, err := os.ReadFile(path)
	return err == nil && string(marker) == expected
}

func writeCloneMarker(path, stage string) error {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	_, err = file.WriteString(filepath.Base(stage))
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	return err
}

func CleanupClone(directory, stage string) error {
	actual, err := canonical(stage)
	if err != nil || !samePath(actual, stage) || !validCloneStage(directory, stage) || !markerMatches(filepath.Join(stage, "reservation"), stage) {
		return nil
	}
	return os.RemoveAll(stage)
}

func emptyCloneTarget(directory string) error {
	info, err := os.Lstat(directory)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return preparationError("克隆目标必须是尚不存在或为空的普通目录", err)
	}
	entries, err := os.ReadDir(directory)
	if err != nil || len(entries) != 0 {
		return preparationError("克隆目标必须是空目录，已有文件已保留", err)
	}
	return nil
}
