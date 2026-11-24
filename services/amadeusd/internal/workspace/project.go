package workspace

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// ProjectPath resolves the selected directory before checking the allowed roots.
func ProjectPath(roots []string, path string) (string, error) {
	if !filepath.IsAbs(path) {
		return "", preparationError("项目工作目录必须使用节点上的绝对路径", fmt.Errorf("invalid project directory"))
	}
	resolved, err := canonical(path)
	if os.IsNotExist(err) {
		return "", preparationError("请选择执行节点上已经存在的项目目录", err)
	}
	if err != nil {
		return "", preparationError("项目工作目录无法访问，请检查目录及访问权限", err)
	}
	for _, root := range roots {
		rel, err := filepath.Rel(root, resolved)
		if err == nil && (rel == "." || filepath.IsLocal(rel)) {
			return resolved, nil
		}
	}
	return "", preparationError("项目工作目录不在节点允许的范围内，请检查本机目录配置", fmt.Errorf("project directory outside local roots"))
}

func SameDirectory(a, b string) bool {
	first, firstErr := os.Stat(a)
	second, secondErr := os.Stat(b)
	if firstErr == nil && secondErr == nil {
		return os.SameFile(first, second)
	}
	return samePath(a, b)
}

// ProjectDirectory verifies the resolved path and detects a Git repository root.
// The caller persists successful bindings.
func (g Git) ProjectDirectory(ctx context.Context, directory string) (bool, error) {
	info, err := os.Lstat(directory)
	if err != nil || !info.IsDir() {
		return false, preparationError("请选择执行节点上已经存在的项目目录", err)
	}
	actual, err := canonical(directory)
	if err != nil || !samePath(actual, directory) {
		return false, preparationError("项目工作目录已重定向，请重新选择目录", err)
	}
	if _, err := os.Lstat(filepath.Join(directory, ".git")); os.IsNotExist(err) {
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
