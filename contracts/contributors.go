package contracts

import (
	_ "embed"
	"encoding/json"
	"slices"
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

type indicContext struct {
	Viramas      []rune    `json:"viramas"`
	Nuktas       []rune    `json:"nuktas"`
	Consonants   [][2]rune `json:"consonants"`
	PreViramaZWJ bool      `json:"pre_virama_zwj,omitempty"`
}

func (ctx indicContext) consonant(r rune) bool {
	for _, span := range ctx.Consonants {
		if span[0] <= r && r <= span[1] {
			return true
		}
	}
	return false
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
	TagSequences   [][]rune                                 `json:"rgi_tag_sequences"`
	IndicContexts  []indicContext                           `json:"indic_contexts"`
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
	extendedPictographic int
	emojiModifier        int
	emojiModifierBase    int
	evsBase              int
	vs16                 int
	keycapBase           int
	emojiTagSpec         int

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
var contributorTags = contributorTagStrings(UnicodeContributorProps.TagSequences)

func contributorTagStrings(sequences [][]rune) []string {
	tags := make([]string, len(sequences))
	for i, seq := range sequences {
		tags[i] = string(seq)
	}
	return tags
}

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
	masks, seen := contributorMasks(t.Flags)
	validateContributorIntervals(t.Intervals, seen)
	return t, masks
}

func contributorMasks(flags map[string]int) (contributorPropMasks, int) {
	seen := 0
	loaded := 0
	flag := func(name string) int {
		v, ok := flags[name]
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
		extendedPictographic: flag("extended_pictographic"),
		emojiModifier:        flag("emoji_modifier"),
		emojiModifierBase:    flag("emoji_modifier_base"),
		evsBase:              flag("evs_base"),
		vs16:                 flag("vs16"),
		keycapBase:           flag("keycap_base"),
		emojiTagSpec:         flag("emoji_tag_spec"),
	}
	if len(flags) != loaded {
		panic("contracts: unicode-contributor-props.json unexpected flags")
	}
	masks.cursive = masks.joiningLeft | masks.joiningRight | masks.joinCausing
	masks.canJoinLeft = masks.joiningLeft | masks.joinCausing
	masks.canJoinRight = masks.joiningRight | masks.joinCausing
	return masks, seen
}

func validateContributorIntervals(intervals [][3]int, seen int) {
	prevEnd := -1
	for _, iv := range intervals {
		if iv[0] > iv[1] || iv[0] <= prevEnd || iv[1] > maxUnicodeCodePoint || iv[2] <= 0 || iv[2]&^seen != 0 {
			panic("contracts: unicode-contributor-props.json invalid interval ordering")
		}
		prevEnd = iv[1]
	}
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
		addCaseFoldRange(m, r)
	}
	for _, pair := range t.Singles {
		m[rune(pair[0])] = rune(pair[1])
	}
	if len(m) != t.EntryCount {
		panic("contracts: unicode-case-folding.json entry_count mismatch")
	}
	return t, m
}

func addCaseFoldRange(m map[rune]rune, span [4]int) {
	start, end, step, delta := span[0], span[1], span[2], span[3]
	if step <= 0 || end <= start || (end-start)%step != 0 {
		panic("contracts: invalid range in unicode-case-folding.json")
	}
	for cp := start; cp <= end; cp += step {
		m[rune(cp)] = rune(cp + delta)
	}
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
	contributorSpace        = ' '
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
// variation sequences (VS15/VS16), or complete RGI emoji tag sequences.
// Unattached leading combining marks and non-shaping controls are pruned both
// before and after rune truncation so invisible padding cannot bypass exclusion
// or deduplication.
func CleanContributorName(raw string) string {
	limit := ContributorThanks.MaxRunes
	cps := trimContributorEdges(pruneContributorControls(collectContributorRunes(raw, limit)))
	if len(cps) > limit {
		cps = trimContributorEdges(pruneContributorControls(truncateContributor(cps, limit)))
	}
	return string(cps)
}

// A complete keycap cut before U+20E3 loses its VS16. An independent
// registered ASCII variation sequence at the same boundary stays intact.
func truncateContributor(cps []rune, limit int) []rune {
	if cps[limit] == contributorEnclosingKey && limit >= 2 && cps[limit-1] == contributorVS16 &&
		contributorProp(cps[limit-2])&contributorProps.keycapBase != 0 {
		limit--
	}
	for limit > 0 && contributorProp(cps[limit-1])&contributorProps.emojiTagSpec != 0 {
		limit--
	}
	return cps[:limit]
}

// Count only runes that survive pruning. Leading separators are free,
// and each retained base admits at most one RGI tag or EVS and two joiners.
func collectContributorRunes(raw string, limit int) []rune {
	cps := make([]rune, 0, min(len(raw), limit*2))
	count := 0
	pendingSpace, attachable := false, false
	for offset, r := range raw {
		props := contributorProp(r)
		switch {
		case count > limit:
			return contributorLookahead(cps, raw[offset:])
		case props&contributorProps.whiteSpace != 0:
			pendingSpace = len(cps) > 0
			attachable = false
		case props&contributorProps.ignorable != 0:
			if attachable && contributorControlCandidate(cps, r) {
				cps = append(cps, r)
			}
		case canAppendContributorBase(cps, r, props, attachable):
			if pendingSpace {
				cps = append(cps, contributorSpace)
				count++
				pendingSpace = false
			}
			cps = appendContributorBase(cps, r, raw[offset:])
			count++
			attachable = !isContributorEdgeSeparator(r)
		}
	}
	return cps
}

func canAppendContributorBase(cps []rune, r rune, props int, attachable bool) bool {
	if props&contributorProps.combiningMark != 0 && !attachable {
		return false
	}
	return len(cps) > 0 || !isContributorEdgeSeparator(r)
}

// Compare contiguous raw input so dropping an ignorable cannot forge an RGI
// flag. The ordinary scan discards every individual tag character.
func appendContributorBase(cps []rune, r rune, suffix string) []rune {
	if r == contributorBlackFlag {
		for i, tag := range contributorTags {
			if strings.HasPrefix(suffix, tag) {
				return append(cps, UnicodeContributorProps.TagSequences[i]...)
			}
		}
	}
	return append(cps, r)
}

func contributorJoiner(r rune) bool {
	return r == contributorJoinZWNJ || r == contributorJoinZWJ
}

func contributorControlCandidate(cps []rune, r rune) bool {
	n := len(cps)
	if r == contributorVS15 || r == contributorVS16 {
		return contributorProp(cps[n-1])&contributorProps.evsBase != 0
	}
	// Adjacent joiners block each other. Keep the first pair as context
	// (the first ZWJ may still form an Indic half-form).
	return contributorJoiner(r) && (n < 2 || !contributorJoiner(cps[n-1]) || !contributorJoiner(cps[n-2]))
}

// Beyond the cut only the nearest cursive neighbor can affect the first
// pruning pass. A transparent run cannot end in an EVS base, so selectors
// there are discarded just as in the ordinary scan. Another joiner blocks it.
func contributorLookahead(cps []rune, suffix string) []rune {
	i := len(cps) - 1
	for i >= 0 && contributorProp(cps[i])&contributorProps.joinTransparent != 0 {
		i--
	}
	if i < 0 || !contributorJoiner(cps[i]) {
		return cps
	}
	for _, r := range suffix {
		if contributorJoiner(r) {
			break
		}
		if contributorProp(r)&(contributorProps.joinTransparent|contributorProps.ignorable) == 0 {
			return append(cps, r)
		}
	}
	return cps
}

// Only joiners depend on right context. Repeat after truncation to drop
// any joiner whose shaping neighbor was cut off.
func pruneContributorControls(cps []rune) []rune {
	out := make([]rune, 0, len(cps))
	for i, r := range cps {
		if !contributorJoiner(r) || isContributorShapingJoin(cps, i, r) {
			out = append(out, r)
		}
	}
	return out
}

func isContributorShapingJoin(cps []rune, i int, joiner rune) bool {
	if i == 0 {
		return false
	}
	if isContributorIndicJoin(cps, i, joiner) {
		return true
	}
	if i+1 >= len(cps) {
		return false
	}
	if joiner == contributorJoinZWJ {
		return isContributorEmojiJoin(cps, i) || isContributorCursiveZWJ(cps, i)
	}
	return isContributorCursiveZWNJ(cps, i)
}

// UTS #51 Emoji ZWJ: right side must be Extended_Pictographic; left side must be
// Extended_Pictographic, Extended_Pictographic + VS16, or Emoji_Modifier_Base + Emoji_Modifier.
func isContributorEmojiJoin(cps []rune, i int) bool {
	if contributorProp(cps[i+1])&contributorProps.extendedPictographic == 0 {
		return false
	}
	prev := contributorProp(cps[i-1])
	if prev&contributorProps.extendedPictographic != 0 {
		return true
	}
	if i < 2 {
		return false
	}
	if prev&contributorProps.vs16 != 0 {
		return contributorProp(cps[i-2])&contributorProps.extendedPictographic != 0
	}
	return prev&contributorProps.emojiModifier != 0 &&
		contributorProp(cps[i-2])&contributorProps.emojiModifierBase != 0
}

// A half-form/chillu can end at post-virama ZWJ. ZWNJ and pre-virama Sinhala
// touching conjuncts (Consonant + ZWJ + U+0DCA + Consonant) require a same-script
// consonant on both sides.
func isContributorIndicJoin(cps []rune, i int, joiner rune) bool {
	if isContributorPostViramaJoin(cps, i, joiner) {
		return true
	}
	return joiner == contributorJoinZWJ && isContributorPreViramaZWJ(cps, i)
}

func isContributorPostViramaJoin(cps []rune, i int, joiner rune) bool {
	if i < 2 {
		return false
	}
	for _, ctx := range UnicodeContributorProps.IndicContexts {
		if !slices.Contains(ctx.Viramas, cps[i-1]) {
			continue
		}
		base := i - 2
		if base > 0 && slices.Contains(ctx.Nuktas, cps[base]) {
			base--
		}
		if ctx.consonant(cps[base]) {
			return joiner == contributorJoinZWJ || (i+1 < len(cps) && ctx.consonant(cps[i+1]))
		}
	}
	return false
}

func isContributorPreViramaZWJ(cps []rune, i int) bool {
	if i+2 >= len(cps) {
		return false
	}
	for _, ctx := range UnicodeContributorProps.IndicContexts {
		if ctx.PreViramaZWJ && slices.Contains(ctx.Viramas, cps[i+1]) &&
			ctx.consonant(cps[i-1]) && ctx.consonant(cps[i+2]) {
			return true
		}
	}
	return false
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
