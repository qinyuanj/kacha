package contracts

import (
	_ "embed"
	"encoding/json"
	"sort"
	"strings"
)

//go:embed contributor-thanks.json
var contributorThanksJSON []byte

//go:embed unicode-case-folding.json
var unicodeCaseFoldingJSON []byte

//go:embed unicode-contributor-props.json
var unicodeContributorPropsJSON []byte

// ContributorThanksCase is a cross-language parity sample shared by Go and TypeScript tests.
type ContributorThanksCase struct {
	Name string `json:"name"`
	Raw  string `json:"raw"`
	Want string `json:"want"`
}

// ContributorThanksDedupCase is a cross-language Unicode deduplication sample
// shared by Go and TypeScript tests.
type ContributorThanksDedupCase struct {
	Name   string   `json:"name"`
	Inputs []string `json:"inputs"`
	Want   []string `json:"want"`
}

// ContributorThanksPolicy is the single source of truth for live contributor name
// truncation limit, edge separators, and shared parity cases between Go and TypeScript.
type ContributorThanksPolicy struct {
	MaxRunes       int                          `json:"max_runes"`
	EdgeSeparators string                       `json:"edge_separators"`
	Cases          []ContributorThanksCase      `json:"cases"`
	DedupCases     []ContributorThanksDedupCase `json:"dedup_cases"`
}

// UnicodeCaseFoldingTable holds the pinned-version Unicode CaseFolding data
// shared between Go and TypeScript so neither runtime falls back to
// version-dependent ToLower behavior.
type UnicodeCaseFoldingTable struct {
	UnicodeVersion string            `json:"unicode_version"`
	SourceURL      string            `json:"source_url"`
	SourceDate     string            `json:"source_date"`
	SourceSHA256   string            `json:"source_sha256"`
	Statuses       []string          `json:"statuses"`
	Overrides      map[string]string `json:"overrides"`
	License        string            `json:"license"`
	EntryCount     int               `json:"entry_count"`
	Ranges         [][4]int          `json:"ranges"`
	Singles        [][2]int          `json:"singles"`
}

// UnicodeContributorPropsSource records one verified upstream UCD source file.
type UnicodeContributorPropsSource struct {
	URL    string `json:"url"`
	SHA256 string `json:"sha256"`
}

// UnicodeContributorPropsTable holds the pinned Unicode 17.0.0 character
// classification and contextual shaping table shared between Go and TypeScript.
type UnicodeContributorPropsTable struct {
	UnicodeVersion string                                   `json:"unicode_version"`
	Sources        map[string]UnicodeContributorPropsSource `json:"sources"`
	Policy         string                                   `json:"policy"`
	License        string                                   `json:"license"`
	LicenseURL     string                                   `json:"license_url"`
	Flags          map[string]int                           `json:"flags"`
	IntervalCount  int                                      `json:"interval_count"`
	Intervals      [][3]int                                 `json:"intervals"`
}

const maxUnicodeCodePoint = 0x10FFFF

// Contributor name character flags, matching the flags map in unicode-contributor-props.json.
const (
	contributorPropWhiteSpace = 1 << iota
	contributorPropIgnorable
	contributorPropCombiningMark
	contributorPropJoinTransparent
	contributorPropJoiningLeft
	contributorPropJoiningRight
	contributorPropJoinCausing
	contributorPropVirama
	contributorPropIndicFollow
	contributorPropExtendedPictographic
	contributorPropEmojiModifier
	contributorPropEVSBase
	contributorPropVS16
	contributorPropKeycapBase
)

const (
	contributorMaskEmojiTrailer = contributorPropEmojiModifier | contributorPropVS16
	contributorMaskCursive      = contributorPropJoiningLeft | contributorPropJoiningRight | contributorPropJoinCausing
	contributorMaskCanJoinLeft  = contributorPropJoiningLeft | contributorPropJoinCausing
	contributorMaskCanJoinRight = contributorPropJoiningRight | contributorPropJoinCausing
)

// ContributorThanks holds the parsed shared policy embedded from contributor-thanks.json.
var ContributorThanks = mustLoadContributorThanks()

// UnicodeCaseFolding holds the parsed metadata and compact table embedded from unicode-case-folding.json.
var UnicodeCaseFolding, unicodeCaseFoldingMap = mustLoadUnicodeCaseFolding()

// UnicodeContributorProps holds the pinned Unicode 17.0.0 property table embedded from unicode-contributor-props.json.
var UnicodeContributorProps = mustLoadUnicodeContributorProps()

func mustLoadContributorThanks() ContributorThanksPolicy {
	var p ContributorThanksPolicy
	if err := json.Unmarshal(contributorThanksJSON, &p); err != nil {
		panic("contracts: invalid contributor-thanks.json: " + err.Error())
	}
	if p.MaxRunes <= 0 || p.EdgeSeparators == "" {
		panic("contracts: contributor-thanks.json missing required fields")
	}
	return p
}

func mustLoadUnicodeContributorProps() UnicodeContributorPropsTable {
	var t UnicodeContributorPropsTable
	if err := json.Unmarshal(unicodeContributorPropsJSON, &t); err != nil {
		panic("contracts: invalid unicode-contributor-props.json: " + err.Error())
	}
	if t.UnicodeVersion != "17.0.0" || t.License != "Unicode-3.0" || t.IntervalCount <= 0 || t.IntervalCount != len(t.Intervals) {
		panic("contracts: unicode-contributor-props.json metadata mismatch")
	}
	expectedFlags := map[string]int{
		"white_space":           contributorPropWhiteSpace,
		"ignorable":             contributorPropIgnorable,
		"combining_mark":        contributorPropCombiningMark,
		"join_transparent":      contributorPropJoinTransparent,
		"joining_left":          contributorPropJoiningLeft,
		"joining_right":         contributorPropJoiningRight,
		"join_causing":          contributorPropJoinCausing,
		"virama":                contributorPropVirama,
		"indic_follow":          contributorPropIndicFollow,
		"extended_pictographic": contributorPropExtendedPictographic,
		"emoji_modifier":        contributorPropEmojiModifier,
		"evs_base":              contributorPropEVSBase,
		"vs16":                  contributorPropVS16,
		"keycap_base":           contributorPropKeycapBase,
	}
	if len(t.Flags) != len(expectedFlags) {
		panic("contracts: unicode-contributor-props.json flags mismatch")
	}
	for name, want := range expectedFlags {
		if t.Flags[name] != want {
			panic("contracts: unicode-contributor-props.json flag " + name + " mismatch")
		}
	}
	prevEnd := -1
	for _, iv := range t.Intervals {
		if iv[0] > iv[1] || iv[0] <= prevEnd || iv[1] > maxUnicodeCodePoint || iv[2] <= 0 {
			panic("contracts: unicode-contributor-props.json invalid interval ordering")
		}
		prevEnd = iv[1]
	}
	return t
}

func mustLoadUnicodeCaseFolding() (UnicodeCaseFoldingTable, map[rune]rune) {
	var t UnicodeCaseFoldingTable
	if err := json.Unmarshal(unicodeCaseFoldingJSON, &t); err != nil {
		panic("contracts: invalid unicode-case-folding.json: " + err.Error())
	}
	if t.UnicodeVersion == "" || t.EntryCount <= 0 {
		panic("contracts: unicode-case-folding.json missing required fields")
	}
	m := make(map[rune]rune, t.EntryCount)
	for _, r := range t.Ranges {
		start, end, step, delta := r[0], r[1], r[2], r[3]
		if step <= 0 || end <= start || (end-start)%step != 0 {
			panic("contracts: invalid range in unicode-case-folding.json")
		}
		for cp := start; cp <= end; cp += step {
			m[rune(cp)] = rune(cp + delta)
		}
	}
	for _, pair := range t.Singles {
		m[rune(pair[0])] = rune(pair[1])
	}
	if len(m) != t.EntryCount {
		panic("contracts: unicode-case-folding.json entry_count mismatch")
	}
	return t, m
}

// FoldCaseRune maps r using the pinned Unicode CaseFolding table only.
// Unlisted code points are returned unchanged without falling back to unicode.ToLower.
func FoldCaseRune(r rune) rune {
	if mapped, ok := unicodeCaseFoldingMap[r]; ok {
		return mapped
	}
	return r
}

// FoldCase folds every rune in s using the pinned Unicode CaseFolding table.
func FoldCase(s string) string {
	return strings.Map(FoldCaseRune, s)
}

const (
	contributorJoinZWNJ = '\u200C'
	contributorJoinZWJ  = '\u200D'
	contributorVS16     = '\uFE0F'
	contributorSpace    = ' '
)

// contributorProp returns the pinned Unicode 17.0.0 property mask for r via binary search.
func contributorProp(r rune) int {
	if r < 0 || r > maxUnicodeCodePoint {
		return 0
	}
	intervals := UnicodeContributorProps.Intervals
	idx := sort.Search(len(intervals), func(i int) bool { return intervals[i][1] >= int(r) })
	if idx < len(intervals) && intervals[idx][0] <= int(r) {
		return intervals[idx][2]
	}
	return 0
}

func isContributorEdgeSeparator(r rune) bool {
	return strings.ContainsRune(ContributorThanks.EdgeSeparators, r)
}

// CleanContributorName normalizes a live contributor name using the shared
// contracts/contributor-thanks.json limits/edge separators and the pinned
// Unicode 17.0.0 table in unicode-contributor-props.json. White_Space (plus
// zero-ink blanks U+2800/U+13441/U+13442) collapses to ASCII space; Cc/Cf/Cs/Co/Cn
// and Default_Ignorable_Code_Point (plus U+16FE4/U+1D159) are removed unless they
// are contextually valid shaping joiners (Unicode Chapter 9 cursive ZWNJ/ZWJ,
// Indic virama conjuncts, UTS #51 emoji ZWJ) or official UTS #51 VS16 sequences.
// Unattached leading combining marks and non-shaping join controls are pruned
// both before and after rune truncation so invisible padding cannot bypass
// exclusion or deduplication.
func CleanContributorName(raw string) string {
	policy := ContributorThanks
	initCap := min(len(raw), policy.MaxRunes*2)
	cps := make([]rune, 0, initCap)
	pendingSpace := false
	attachable := false
	nonControlCount := 0
	awaitingJoinRight := false
	for _, r := range raw {
		props := contributorProp(r)
		if nonControlCount > policy.MaxRunes {
			if !awaitingJoinRight || props&contributorPropWhiteSpace != 0 {
				break
			}
			if props&contributorPropIgnorable != 0 {
				if r == contributorVS16 || r == contributorJoinZWNJ || r == contributorJoinZWJ {
					break
				}
				continue
			}
			if props&contributorPropJoinTransparent != 0 {
				continue
			}
			cps = append(cps, r)
			break
		}
		if props&contributorPropWhiteSpace != 0 {
			if len(cps) > 0 {
				pendingSpace = true
			}
			attachable = false
			awaitingJoinRight = false
			continue
		}
		if props&contributorPropIgnorable != 0 {
			prevLen := len(cps)
			cps, attachable = appendContributorIgnorable(cps, r, attachable)
			if !attachable {
				awaitingJoinRight = false
			} else if len(cps) > prevLen && (r == contributorJoinZWNJ || r == contributorJoinZWJ) {
				awaitingJoinRight = true
			} else if len(cps) > prevLen && r == contributorVS16 {
				awaitingJoinRight = false
			}
			continue
		}
		if props&contributorPropCombiningMark != 0 && !attachable {
			continue
		}
		if len(cps) == 0 && isContributorEdgeSeparator(r) {
			attachable = false
			awaitingJoinRight = false
			continue
		}
		if pendingSpace {
			cps = append(cps, contributorSpace)
			pendingSpace = false
			nonControlCount++
			awaitingJoinRight = false
		}
		cps = append(cps, r)
		nonControlCount++
		attachable = !isContributorEdgeSeparator(r)
		awaitingJoinRight = awaitingJoinRight && props&contributorPropJoinTransparent != 0
	}
	cps = trimContributorEdges(pruneContributorControls(cps))
	if len(cps) > policy.MaxRunes {
		cps = trimContributorEdges(pruneContributorControls(cps[:policy.MaxRunes]))
	}
	return string(cps)
}

// appendContributorIgnorable handles ignorable code points encountered during the
// first pass. Contextual join controls and VS16 are kept for the second pass only
// when they directly follow an attachable base (never whitespace or edge separator).
func appendContributorIgnorable(cps []rune, r rune, attachable bool) ([]rune, bool) {
	if !attachable {
		return cps, false
	}
	switch r {
	case contributorJoinZWNJ, contributorJoinZWJ:
		return append(cps, r), true
	case contributorVS16:
		return append(cps, r), true
	default:
		return cps, true
	}
}

// pruneContributorControls removes VS16 and join controls that are not part of a
// valid emoji/keycap/Indic/cursive shaping context. It runs on the collected runes
// and again on the truncated prefix so slicing never leaves a dangling control.
func pruneContributorControls(cps []rune) []rune {
	out := make([]rune, 0, min(len(cps), ContributorThanks.MaxRunes*2))
	for i, r := range cps {
		if r == contributorVS16 {
			if i > 0 && isContributorVS16Attached(cps, i) {
				out = append(out, r)
			}
			continue
		}
		if r == contributorJoinZWNJ || r == contributorJoinZWJ {
			if isContributorShapingJoin(cps, i, r) {
				out = append(out, r)
			}
			continue
		}
		out = append(out, r)
	}
	return out
}

// isContributorVS16Attached reports whether U+FE0F at i forms an official UTS #51
// emoji variation sequence: any registered non-keycap emoji-variation-sequences.txt
// base (including default Emoji_Presentation bases such as U+231A), or an ASCII
// keycap base followed by U+20E3 COMBINING ENCLOSING KEYCAP.
func isContributorVS16Attached(cps []rune, i int) bool {
	prevProps := contributorProp(cps[i-1])
	if prevProps&contributorPropEVSBase != 0 {
		return true
	}
	return prevProps&contributorPropKeycapBase != 0 && i+1 < len(cps) && cps[i+1] == '\u20E3'
}

// isContributorShapingJoin reports whether the join control at i is contextually
// functional: an Indic virama join before a consonant/vowel, an emoji ZWJ sequence
// (UTS #51), or an internal Unicode Chapter 9 cursive ZWJ/ZWNJ join across
// Joining_Type=T transparent marks.
func isContributorShapingJoin(cps []rune, i int, joiner rune) bool {
	if i == 0 || i+1 >= len(cps) {
		return false
	}
	prevProps := contributorProp(cps[i-1])
	nextProps := contributorProp(cps[i+1])
	if prevProps&contributorPropVirama != 0 && nextProps&contributorPropIndicFollow != 0 {
		return true
	}
	if joiner == contributorJoinZWJ {
		if nextProps&contributorPropExtendedPictographic != 0 &&
			contributorBaseLeftProps(cps, i, contributorMaskEmojiTrailer)&contributorPropExtendedPictographic != 0 {
			return true
		}
		return isContributorCursiveZWJ(cps, i)
	}
	return isContributorCursiveZWNJ(cps, i)
}

// isContributorCursiveZWJ preserves internal cursive ZWJ only when both nearest
// non-transparent neighbors belong to cursive joining types ({L,R,D,C}), they do
// not already join each other, and at least one side has a joining glyph form
// ({L,D} or {R,D}) that connects to ZWJ (Type C) -- e.g. DAL + [T*] + ZWJ + BEH.
func isContributorCursiveZWJ(cps []rune, i int) bool {
	rightProps := contributorBaseRightProps(cps, i, contributorPropJoinTransparent)
	if rightProps&contributorMaskCursive == 0 {
		return false
	}
	leftProps := contributorBaseLeftProps(cps, i, contributorPropJoinTransparent)
	if leftProps&contributorMaskCursive == 0 {
		return false
	}
	leftCanJoin := leftProps&contributorMaskCanJoinLeft != 0
	rightCanJoin := rightProps&contributorMaskCanJoinRight != 0
	if leftCanJoin && rightCanJoin {
		return false
	}
	return (!leftCanJoin && rightProps&contributorPropJoiningRight != 0) ||
		(!rightCanJoin && leftProps&contributorPropJoiningLeft != 0)
}

// isContributorCursiveZWNJ preserves cursive ZWNJ when the nearest non-transparent
// neighbors would otherwise join ({L,D,C} before {R,D,C}) and at least one side has
// a joining glyph form ({L,D} or {R,D}) changed by breaking the join.
func isContributorCursiveZWNJ(cps []rune, i int) bool {
	rightProps := contributorBaseRightProps(cps, i, contributorPropJoinTransparent)
	if rightProps&contributorMaskCanJoinRight == 0 {
		return false
	}
	leftProps := contributorBaseLeftProps(cps, i, contributorPropJoinTransparent)
	if leftProps&contributorMaskCanJoinLeft == 0 {
		return false
	}
	return leftProps&contributorPropJoiningLeft != 0 || rightProps&contributorPropJoiningRight != 0
}

// contributorBaseLeftProps scans left from i skipping transparent runes in skipMask
// and returns the property mask of the first remaining rune (or 0 if none).
func contributorBaseLeftProps(cps []rune, i, skipMask int) int {
	for j := i - 1; j >= 0; j-- {
		props := contributorProp(cps[j])
		if props&skipMask != 0 {
			continue
		}
		return props
	}
	return 0
}

// contributorBaseRightProps scans right from i skipping transparent runes in skipMask
// and returns the property mask of the first remaining rune (or 0 if none).
func contributorBaseRightProps(cps []rune, i, skipMask int) int {
	for j := i + 1; j < len(cps); j++ {
		props := contributorProp(cps[j])
		if props&skipMask != 0 {
			continue
		}
		return props
	}
	return 0
}

func trimContributorEdges(cps []rune) []rune {
	lo, hi := 0, len(cps)
	for lo < hi && isContributorEdgeSeparator(cps[lo]) {
		lo++
	}
	for hi > lo && isContributorEdgeSeparator(cps[hi-1]) {
		hi--
	}
	return cps[lo:hi]
}
