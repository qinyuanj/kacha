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

// UnicodeContributorPropsTable holds the pinned Unicode property table
// shared between Go and TypeScript.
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

// contributorPropMasks binds flag bits directly from unicode-contributor-props.json
// so bit positions are defined in a single place across Python, Go, and TypeScript.
type contributorPropMasks struct {
	whiteSpace           int
	ignorable            int
	combiningMark        int
	joinTransparent      int
	joiningLeft          int
	joiningRight         int
	joinCausing          int
	virama               int
	indicFollow          int
	extendedPictographic int
	emojiModifier        int
	evsBase              int
	vs16                 int
	keycapBase           int
	emojiTagSpec         int

	emojiTrailer int
	cursive      int
	canJoinLeft  int
	canJoinRight int
}

// ContributorThanks holds the parsed shared policy embedded from contributor-thanks.json.
var ContributorThanks = mustLoadContributorThanks()

// UnicodeCaseFolding holds the parsed metadata and compact table embedded from unicode-case-folding.json.
var UnicodeCaseFolding, unicodeCaseFoldingMap = mustLoadUnicodeCaseFolding()

// UnicodeContributorProps holds the pinned Unicode property table embedded from unicode-contributor-props.json.
var UnicodeContributorProps, contributorProps = mustLoadUnicodeContributorProps()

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

func mustLoadUnicodeContributorProps() (UnicodeContributorPropsTable, contributorPropMasks) {
	var t UnicodeContributorPropsTable
	if err := json.Unmarshal(unicodeContributorPropsJSON, &t); err != nil {
		panic("contracts: invalid unicode-contributor-props.json: " + err.Error())
	}
	if t.UnicodeVersion == "" || t.UnicodeVersion != UnicodeCaseFolding.UnicodeVersion ||
		t.License == "" || t.License != UnicodeCaseFolding.License ||
		t.IntervalCount <= 0 || t.IntervalCount != len(t.Intervals) {
		panic("contracts: unicode-contributor-props.json metadata mismatch")
	}
	seen := 0
	loaded := 0
	flag := func(name string) int {
		v, ok := t.Flags[name]
		if !ok || v <= 0 || (v&(v-1)) != 0 || seen&v != 0 {
			panic("contracts: unicode-contributor-props.json invalid flag " + name)
		}
		seen |= v
		loaded++
		return v
	}
	masks := contributorPropMasks{
		whiteSpace:           flag("white_space"),
		ignorable:            flag("ignorable"),
		combiningMark:        flag("combining_mark"),
		joinTransparent:      flag("join_transparent"),
		joiningLeft:          flag("joining_left"),
		joiningRight:         flag("joining_right"),
		joinCausing:          flag("join_causing"),
		virama:               flag("virama"),
		indicFollow:          flag("indic_follow"),
		extendedPictographic: flag("extended_pictographic"),
		emojiModifier:        flag("emoji_modifier"),
		evsBase:              flag("evs_base"),
		vs16:                 flag("vs16"),
		keycapBase:           flag("keycap_base"),
		emojiTagSpec:         flag("emoji_tag_spec"),
	}
	if len(t.Flags) != loaded {
		panic("contracts: unicode-contributor-props.json unexpected flags")
	}
	masks.emojiTrailer = masks.emojiModifier | masks.vs16
	masks.cursive = masks.joiningLeft | masks.joiningRight | masks.joinCausing
	masks.canJoinLeft = masks.joiningLeft | masks.joinCausing
	masks.canJoinRight = masks.joiningRight | masks.joinCausing

	prevEnd := -1
	for _, iv := range t.Intervals {
		if iv[0] > iv[1] || iv[0] <= prevEnd || iv[1] > maxUnicodeCodePoint || iv[2] <= 0 || iv[2]&^seen != 0 {
			panic("contracts: unicode-contributor-props.json invalid interval ordering")
		}
		prevEnd = iv[1]
	}
	return t, masks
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
	contributorJoinZWNJ     = '\u200C'
	contributorJoinZWJ      = '\u200D'
	contributorVS15         = '\uFE0E'
	contributorVS16         = '\uFE0F'
	contributorEnclosingKey = '\u20E3'
	contributorBlackFlag    = '\U0001F3F4'
	contributorCancelTag    = '\U000E007F'
	contributorSpace        = ' '
	contributorMinTagSpecs  = 2
	contributorMaxTagSpecs  = 6
)

// contributorProp returns the pinned Unicode property mask for r via binary search.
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
// Indic virama half-form/chillu/conjuncts, UTS #51 emoji ZWJ), official UTS #51
// variation sequences (VS15/VS16), or UTS #51 subdivision emoji tag sequences.
// Unattached leading combining marks and non-shaping controls are pruned both
// before and after rune truncation so invisible padding cannot bypass exclusion
// or deduplication.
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
			if !awaitingJoinRight || props&contributorProps.whiteSpace != 0 {
				break
			}
			if props&contributorProps.ignorable != 0 {
				if r == contributorVS15 || r == contributorVS16 || r == contributorJoinZWNJ || r == contributorJoinZWJ {
					break
				}
				continue
			}
			if props&contributorProps.joinTransparent != 0 {
				continue
			}
			cps = append(cps, r)
			break
		}
		if props&contributorProps.whiteSpace != 0 {
			if len(cps) > 0 {
				pendingSpace = true
			}
			attachable = false
			awaitingJoinRight = false
			continue
		}
		if props&contributorProps.ignorable != 0 {
			prevLen := len(cps)
			cps, attachable = appendContributorIgnorable(cps, r, props, attachable)
			if !attachable {
				awaitingJoinRight = false
			} else if len(cps) > prevLen && (r == contributorJoinZWNJ || r == contributorJoinZWJ) {
				awaitingJoinRight = true
			} else if len(cps) > prevLen && (r == contributorVS15 || r == contributorVS16) {
				awaitingJoinRight = false
			}
			continue
		}
		if props&contributorProps.combiningMark != 0 && !attachable {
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
		awaitingJoinRight = awaitingJoinRight && props&contributorProps.joinTransparent != 0
	}
	cps = trimContributorEdges(pruneContributorControls(cps))
	if len(cps) > policy.MaxRunes {
		cps = trimContributorEdges(pruneContributorControls(cps[:policy.MaxRunes]))
	}
	return string(cps)
}

// appendContributorIgnorable handles ignorable code points encountered during the
// first pass. Contextual join controls, valid variation selector candidates, and
// bounded subdivision tag candidates are kept for the second pass only when they
// follow an attachable base (never whitespace or edge separator).
func appendContributorIgnorable(cps []rune, r rune, props int, attachable bool) ([]rune, bool) {
	if !attachable || len(cps) == 0 {
		return cps, false
	}
	switch {
	case r == contributorJoinZWNJ || r == contributorJoinZWJ:
		return append(cps, r), true
	case r == contributorVS15:
		if contributorProp(cps[len(cps)-1])&contributorProps.evsBase != 0 {
			return append(cps, r), true
		}
		return cps, true
	case r == contributorVS16:
		if contributorProp(cps[len(cps)-1])&(contributorProps.evsBase|contributorProps.keycapBase) != 0 {
			return append(cps, r), true
		}
		return cps, true
	case props&contributorProps.emojiTagSpec != 0:
		count := trailingTagSpecCount(cps)
		if len(cps) > count && cps[len(cps)-1-count] == contributorBlackFlag && count <= contributorMaxTagSpecs {
			return append(cps, r), true
		}
		return cps, true
	case r == contributorCancelTag:
		if contributorProp(cps[len(cps)-1])&contributorProps.emojiTagSpec != 0 {
			return append(cps, r), true
		}
		return cps, true
	default:
		return cps, true
	}
}

func trailingTagSpecCount(cps []rune) int {
	count := 0
	for i := len(cps) - 1; i >= 0 && contributorProp(cps[i])&contributorProps.emojiTagSpec != 0; i-- {
		count++
	}
	return count
}

// matchContributorEmojiTagSequence returns the extra rune count after U+1F3F4
// when cps[i:] starts a valid UTS #51 subdivision tag sequence (2..6 tag specs
// terminated by U+E007F), or 0 otherwise.
func matchContributorEmojiTagSequence(cps []rune, i int) int {
	if cps[i] != contributorBlackFlag {
		return 0
	}
	n := 0
	for j := i + 1; j < len(cps) && contributorProp(cps[j])&contributorProps.emojiTagSpec != 0; j++ {
		n++
	}
	if n < contributorMinTagSpecs || n > contributorMaxTagSpecs {
		return 0
	}
	if i+1+n < len(cps) && cps[i+1+n] == contributorCancelTag {
		return n + 1
	}
	return 0
}

// pruneContributorControls removes variation selectors, emoji tags, and join
// controls that are not part of a valid emoji/keycap/Indic/cursive shaping context.
// It runs on the collected runes and again on the truncated prefix so slicing
// never leaves a dangling control.
func pruneContributorControls(cps []rune) []rune {
	out := make([]rune, 0, min(len(cps), ContributorThanks.MaxRunes*2))
	for i := 0; i < len(cps); i++ {
		r := cps[i]
		if extra := matchContributorEmojiTagSequence(cps, i); extra > 0 {
			out = append(out, cps[i:i+1+extra]...)
			i += extra
			continue
		}
		if r == contributorCancelTag || contributorProp(r)&contributorProps.emojiTagSpec != 0 {
			continue
		}
		if r == contributorVS15 {
			if i > 0 && contributorProp(cps[i-1])&contributorProps.evsBase != 0 {
				out = append(out, r)
			}
			continue
		}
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
	if prevProps&contributorProps.evsBase != 0 {
		return true
	}
	return prevProps&contributorProps.keycapBase != 0 && i+1 < len(cps) && cps[i+1] == contributorEnclosingKey
}

// isContributorShapingJoin reports whether the join control at i is contextually
// functional: an Indic virama ZWJ (including word-final half-form/chillu) or virama
// ZWNJ before a following Indic letter, an emoji ZWJ sequence (UTS #51), or an
// internal Unicode Chapter 9 cursive ZWJ/ZWNJ join across Joining_Type=T marks.
func isContributorShapingJoin(cps []rune, i int, joiner rune) bool {
	if i == 0 {
		return false
	}
	prevProps := contributorProp(cps[i-1])
	if joiner == contributorJoinZWJ && prevProps&contributorProps.virama != 0 {
		return true
	}
	if i+1 >= len(cps) {
		return false
	}
	nextProps := contributorProp(cps[i+1])
	if prevProps&contributorProps.virama != 0 && nextProps&contributorProps.indicFollow != 0 {
		return true
	}
	if joiner == contributorJoinZWJ {
		if nextProps&contributorProps.extendedPictographic != 0 &&
			contributorBaseLeftProps(cps, i, contributorProps.emojiTrailer)&contributorProps.extendedPictographic != 0 {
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
	rightProps := contributorBaseRightProps(cps, i, contributorProps.joinTransparent)
	if rightProps&contributorProps.cursive == 0 {
		return false
	}
	leftProps := contributorBaseLeftProps(cps, i, contributorProps.joinTransparent)
	if leftProps&contributorProps.cursive == 0 {
		return false
	}
	leftCanJoin := leftProps&contributorProps.canJoinLeft != 0
	rightCanJoin := rightProps&contributorProps.canJoinRight != 0
	if leftCanJoin && rightCanJoin {
		return false
	}
	return (!leftCanJoin && rightProps&contributorProps.joiningRight != 0) ||
		(!rightCanJoin && leftProps&contributorProps.joiningLeft != 0)
}

// isContributorCursiveZWNJ preserves cursive ZWNJ when the nearest non-transparent
// neighbors would otherwise join ({L,D,C} before {R,D,C}) and at least one side has
// a joining glyph form ({L,D} or {R,D}) changed by breaking the join.
func isContributorCursiveZWNJ(cps []rune, i int) bool {
	rightProps := contributorBaseRightProps(cps, i, contributorProps.joinTransparent)
	if rightProps&contributorProps.canJoinRight == 0 {
		return false
	}
	leftProps := contributorBaseLeftProps(cps, i, contributorProps.joinTransparent)
	if leftProps&contributorProps.canJoinLeft == 0 {
		return false
	}
	return leftProps&contributorProps.joiningLeft != 0 || rightProps&contributorProps.joiningRight != 0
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
