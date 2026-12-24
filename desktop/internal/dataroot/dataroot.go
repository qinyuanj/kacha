package dataroot

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const stateFile = "shell-state.json"

type state struct {
	Root     string `json:"root"`
	Previous string `json:"previous,omitempty"`
}

func StatePath(appDataDir string) string {
	return filepath.Join(appDataDir, stateFile)
}

// Resolution 表示对数据根与状态文件的只读解析候选；
// 调用方应先对 Root 取得跨进程写保护锁，再调用 Commit 创建目录并持久化 shell-state.json。
type Resolution struct {
	Root         string
	statePath    string
	nextPrevious string
	createRoot   bool
}

// Plan 只读解析有效数据根候选（保持既有回退语义），不创建目录、不改写 shell-state.json。
func Plan(statePath, defaultRoot string) (Resolution, error) {
	root := defaultRoot
	previous := ""
	if saved, ok := readState(statePath); ok {
		if saved.Root != "" {
			root = filepath.FromSlash(saved.Root)
		}
		previous = filepath.FromSlash(saved.Previous)
	}
	if root == "" {
		return Resolution{}, errors.New("数据根为空")
	}
	if fallback := fallbackRoot(previous, root); fallback != "" {
		return Resolution{
			Root:         fallback,
			statePath:    statePath,
			nextPrevious: "",
			createRoot:   false,
		}, nil
	}
	return Resolution{
		Root:         root,
		statePath:    statePath,
		nextPrevious: previous,
		createRoot:   true,
	}, nil
}

// Commit 在已持有目标根写保护锁后创建必要的数据根目录并持久化 shell-state.json。
func (r Resolution) Commit() error {
	if r.Root == "" {
		return errors.New("数据根为空")
	}
	if r.createRoot {
		if err := os.MkdirAll(r.Root, 0o755); err != nil {
			return fmt.Errorf("创建数据根 %s: %w", r.Root, err)
		}
	}
	return writeState(r.statePath, r.Root, r.nextPrevious)
}

func Resolve(statePath, defaultRoot string) (string, error) {
	plan, err := Plan(statePath, defaultRoot)
	if err != nil {
		return "", err
	}
	if err := plan.Commit(); err != nil {
		return "", err
	}
	return plan.Root, nil
}

func fallbackRoot(previous, root string) string {
	if previous == "" || strings.EqualFold(previous, root) {
		return ""
	}
	if info, err := os.Stat(root); err == nil && info.IsDir() {
		return ""
	}
	if info, err := os.Stat(previous); err != nil || !info.IsDir() {
		return ""
	}
	return previous
}

func Remember(statePath, root, previous string) error {
	if root == "" {
		return errors.New("数据根为空")
	}
	if strings.EqualFold(previous, root) {
		previous = ""
	}
	return writeState(statePath, root, previous)
}

func readState(statePath string) (state, bool) {
	data, err := os.ReadFile(statePath)
	if err != nil {
		return state{}, false
	}
	var s state
	if err := json.Unmarshal(data, &s); err != nil {
		return state{}, false
	}
	return s, true
}

func writeState(statePath, root, previous string) error {
	if err := os.MkdirAll(filepath.Dir(statePath), 0o755); err != nil {
		return fmt.Errorf("创建应用数据目录 %s: %w", filepath.Dir(statePath), err)
	}
	data, err := json.Marshal(state{Root: filepath.ToSlash(root), Previous: filepath.ToSlash(previous)})
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(statePath), stateFile+".*.tmp")
	if err != nil {
		return fmt.Errorf("写状态文件 %s: %w", statePath, err)
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(append(data, '\n')); err != nil {
		tmp.Close()
		return fmt.Errorf("写状态文件 %s: %w", statePath, err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("写状态文件 %s: %w", statePath, err)
	}
	if err := os.Rename(tmp.Name(), statePath); err != nil {
		return fmt.Errorf("写状态文件 %s: %w", statePath, err)
	}
	return nil
}
