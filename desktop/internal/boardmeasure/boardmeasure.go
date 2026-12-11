package boardmeasure

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/qinyuanj/kacha/desktop/internal/pathguard"
	"github.com/qinyuanj/kacha/desktop/internal/taskref"
)

const BoardFormatVersion = 2

type NodeRef struct {
	ID    string
	Items []string
}

type refs struct{ items map[string]bool }

func (r *refs) add(item string) {
	if item != "" {
		r.items[item] = true
	}
}

func (r *refs) addPath(v any) {
	s, ok := v.(string)
	if !ok {
		return
	}
	rel, ok := relPath(s)
	if !ok {
		return
	}
	if dir, ok := taskref.TaskDirOfRelPath(rel); ok {
		r.add(dir)
		return
	}
	r.add(rel)
}

func (r *refs) addTaskID(v any) {
	if s, ok := v.(string); ok {
		if dir, ok := taskref.TaskDirOfTaskID(s); ok {
			r.add(dir)
		}
	}
}

func (r *refs) addDeep(v any) {
	switch x := v.(type) {
	case string:
		if rel, ok := relPath(x); ok {
			if dir, ok := taskref.TaskDirOfRelPath(rel); ok {
				r.add(dir)
			}
		}
		if taskref.IsTaskID(x) {
			r.addTaskID(x)
		}
	case []any:
		for _, item := range x {
			r.addDeep(item)
		}
	case map[string]any:
		for _, item := range x {
			r.addDeep(item)
		}
	}
}

func (r *refs) addTaskNode(obj map[string]any) {
	last, ok := obj["last_submitted"].(map[string]any)
	if !ok {
		return
	}
	r.addTaskID(last["task_id"])
	if ids, ok := last["copy_task_ids"].([]any); ok {
		for _, id := range ids {
			r.addTaskID(id)
		}
	}
	if images, ok := last["images"].([]any); ok {
		for _, image := range images {
			if m, ok := image.(map[string]any); ok {
				r.addTaskID(m["task_id"])
				r.addPath(m["path"])
			}
		}
	}
}

func (r *refs) addNode(node any) {
	obj, ok := node.(map[string]any)
	if !ok {
		r.addDeep(node)
		return
	}
	switch obj["type"] {
	case "prompt":
	case "reference":
		r.addPath(obj["path"])
	case "result":
		r.addPath(obj["path"])
		r.addPath(obj["poster"])
		r.addTaskID(obj["task_id"])
	case "task":
		r.addTaskNode(obj)
	default:
		r.addDeep(node)
	}
}

func sorted(items map[string]bool) []string {
	out := make([]string, 0, len(items))
	for item := range items {
		out = append(out, item)
	}
	sort.Strings(out)
	return out
}

func NodeRefs(text string) ([]NodeRef, bool) {
	var raw any
	if err := json.Unmarshal([]byte(text), &raw); err != nil {
		return nil, false
	}
	obj, ok := raw.(map[string]any)
	if !ok {
		return nil, false
	}
	version, ok := obj["format_version"].(float64)
	if !ok || version != float64(int64(version)) || version < 1 || version > BoardFormatVersion {
		return nil, false
	}
	nodes, ok := obj["nodes"].([]any)
	if !ok {
		return nil, false
	}
	out := make([]NodeRef, 0, len(nodes))
	for _, node := range nodes {
		collected := &refs{items: map[string]bool{}}
		collected.addNode(node)
		id := ""
		if o, ok := node.(map[string]any); ok {
			id, _ = o["id"].(string)
		}
		out = append(out, NodeRef{ID: id, Items: sorted(collected.items)})
	}
	return out, true
}

func BoardBytes(root string, main, bak *string) *int64 {
	for _, text := range []*string{main, bak} {
		if text == nil {
			continue
		}
		if total, ok := totalBytes(root, *text); ok {
			return &total
		}
	}
	return nil
}

func totalBytes(root, text string) (int64, bool) {
	nodeRefs, ok := NodeRefs(text)
	if !ok {
		return 0, false
	}
	seen := map[string]bool{}
	total := int64(0)
	for _, node := range nodeRefs {
		for _, item := range node.Items {
			if seen[item] {
				continue
			}
			seen[item] = true
			total += bytesOf(root, item)
		}
	}
	return total, true
}

func bytesOf(root, item string) int64 {
	abs, ok := resolveInside(root, item)
	if !ok {
		return 0
	}
	return treeBytes(abs)
}

func treeBytes(path string) int64 {
	info, err := os.Lstat(path)
	if err != nil || info.Mode()&os.ModeSymlink != 0 {
		return 0
	}
	if !info.IsDir() {
		return info.Size()
	}
	entries, err := os.ReadDir(path)
	if err != nil {
		return 0
	}
	total := int64(0)
	for _, entry := range entries {
		total += treeBytes(filepath.Join(path, entry.Name()))
	}
	return total
}

func relPath(p string) (string, bool) {
	slashed := strings.ReplaceAll(p, "\\", "/")
	if slashed == "" || strings.HasPrefix(slashed, "//") || (len(slashed) > 1 && slashed[1] == ':') {
		return "", false
	}
	for _, part := range strings.Split(slashed, "/") {
		if part == ".." {
			return "", false
		}
	}
	cleaned := filepath.ToSlash(filepath.Clean(filepath.FromSlash(slashed)))
	if cleaned == "" || cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return "", false
	}
	return cleaned, true
}

func resolveInside(root, item string) (string, bool) {
	rel, ok := relPath(item)
	if !ok {
		return "", false
	}
	abs := filepath.Join(root, filepath.FromSlash(rel))
	if !pathguard.InsideOrSame(root, abs) {
		return "", false
	}
	return abs, true
}
