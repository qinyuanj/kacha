package taskref

import (
	"regexp"
	"sort"
	"strings"
)

var (
	dateDir      = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}$`)
	taskIDHead   = regexp.MustCompile(`^([0-9]{4})([0-9]{2})([0-9]{2})T[0-9]{6}Z-`)
	taskIDWhole  = regexp.MustCompile(`^([0-9]{4})([0-9]{2})([0-9]{2})T[0-9]{6}Z-[0-9a-fA-F]{8}$`)
	textTaskPath = regexp.MustCompile(`([0-9]{4}-[0-9]{2}-[0-9]{2})[\\/]([^\\/" ]+)`)
	textTaskID   = regexp.MustCompile(`([0-9]{4})([0-9]{2})([0-9]{2})T[0-9]{6}Z-[0-9a-fA-F]{8}`)
)

func TaskDirOfRelPath(rel string) (string, bool) {
	parts := strings.Split(rel, "/")
	if len(parts) < 3 || !dateDir.MatchString(parts[0]) || parts[1] == "" {
		return "", false
	}
	return parts[0] + "/" + parts[1], true
}

func IsTaskDir(rel string) bool {
	parts := strings.Split(rel, "/")
	return len(parts) == 2 && dateDir.MatchString(parts[0]) && parts[1] != ""
}

func TaskDirOfTaskID(taskID string) (string, bool) {
	c := taskIDHead.FindStringSubmatch(taskID)
	if c == nil {
		return "", false
	}
	return c[1] + "-" + c[2] + "-" + c[3] + "/" + taskID, true
}

func IsTaskID(text string) bool {
	return taskIDWhole.MatchString(text)
}

func TaskDirsInText(text string) []string {
	seen := map[string]bool{}
	add := func(dir string) { seen[dir] = true }
	for _, m := range textTaskPath.FindAllStringSubmatch(text, -1) {
		add(m[1] + "/" + m[2])
	}
	for _, m := range textTaskID.FindAllStringSubmatch(text, -1) {
		add(m[1] + "-" + m[2] + "-" + m[3] + "/" + m[0])
	}
	out := make([]string, 0, len(seen))
	for dir := range seen {
		out = append(out, dir)
	}
	sort.Strings(out)
	return out
}

func CollectRefs(v any, refs map[string]bool) {
	switch x := v.(type) {
	case map[string]any:
		for _, value := range x {
			CollectRefs(value, refs)
		}
	case []any:
		for _, value := range x {
			CollectRefs(value, refs)
		}
	case string:
		for _, dir := range TaskDirsInText(x) {
			refs[dir] = true
		}
	}
}
