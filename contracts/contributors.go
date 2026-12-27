package contracts

import (
	_ "embed"
	"encoding/json"
	"slices"
	"sort"
	"strings"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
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
	FullEntryCount int               `json:"full_entry_count"`
	Ranges         [][4]int          `json:"ranges"`
	Singles        [][2]int          `json:"singles"`
	FullMappings   [][]int           `json:"full_mappings"`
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
var UnicodeCaseFolding, unicodeCaseFoldingMap, unicodeFullCaseFoldingMap = mustLoadUnicodeCaseFolding()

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

func mustLoadUnicodeCaseFolding() (UnicodeCaseFoldingTable, map[rune]rune, map[rune]string) {
	var t UnicodeCaseFoldingTable
	if err := json.Unmarshal(unicodeCaseFoldingJSON, &t); err != nil {
		panic("contracts: invalid unicode-case-folding.json: " + err.Error())
	}
	if t.UnicodeVersion == "" || t.EntryCount <= 0 || t.FullEntryCount <= 0 {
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
	full := make(map[rune]string, t.FullEntryCount)
	for _, entry := range t.FullMappings {
		if len(entry) < 3 {
			panic("contracts: invalid full_mappings entry in unicode-case-folding.json")
		}
		src := rune(entry[0])
		if _, dup := full[src]; dup {
			panic("contracts: duplicate full_mappings entry in unicode-case-folding.json")
		}
		dst := make([]rune, len(entry)-1)
		for i, cp := range entry[1:] {
			dst[i] = rune(cp)
		}
		full[src] = string(dst)
	}
	if len(full) != t.FullEntryCount {
		panic("contracts: unicode-case-folding.json full_entry_count mismatch")
	}
	return t, m, full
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

// FoldCaseRune maps r using the pinned 1-to-1 simple Unicode CaseFolding table
// (statuses C + S plus explicit U+0130 -> 'i' compatibility override).
// Unlisted code points are returned unchanged without falling back to unicode.ToLower.
func FoldCaseRune(r rune) rune {
	if mapped, ok := unicodeCaseFoldingMap[r]; ok {
		return mapped
	}
	return r
}

// FoldCase folds every rune in s using the pinned 1-to-1 simple CaseFolding table.
func FoldCase(s string) string {
	return strings.Map(FoldCaseRune, s)
}

// FoldCaseFull folds every rune in s using the pinned Unicode Full CaseFolding
// table (statuses C + F plus the explicit U+0130 -> 'i' compatibility override).
// Used only for contributor nickname comparison keys so sharp-s (ß/ẞ -> ss) and
// other full folds match without altering simple 1-to-1 account matching.
func FoldCaseFull(s string) string {
	var b strings.Builder
	last := 0
	for i, r := range s {
		if expanded, ok := unicodeFullCaseFoldingMap[r]; ok {
			if b.Len() == 0 {
				b.Grow(len(s) + 8)
			}
			b.WriteString(s[last:i])
			b.WriteString(expanded)
			last = i + utf8.RuneLen(r)
		} else if mapped, ok := unicodeCaseFoldingMap[r]; ok {
			if b.Len() == 0 {
				b.Grow(len(s))
			}
			b.WriteString(s[last:i])
			b.WriteRune(mapped)
			last = i + utf8.RuneLen(r)
		}
	}
	if last == 0 {
		return s
	}
	b.WriteString(s[last:])
	return b.String()
}

const (
	hangulSBase  = 0xAC00
	hangulLBase  = 0x1100
	hangulVBase  = 0x1161
	hangulTBase  = 0x11A7
	hangulLCount = 19
	hangulVCount = 21
	hangulTCount = 28
	hangulNCount = hangulVCount * hangulTCount
	hangulSCount = hangulLCount * hangulNCount
)

func isASCIIRunes(cps []rune) bool {
	for _, r := range cps {
		if r >= utf8.RuneSelf {
			return false
		}
	}
	return true
}

func isASCIIString(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= utf8.RuneSelf {
			return false
		}
	}
	return true
}

func appendCanonicalDecomp(dst []rune, r rune) []rune {
	if r < utf8.RuneSelf {
		return append(dst, r)
	}
	if r >= hangulSBase && r < hangulSBase+hangulSCount {
		sIdx := r - hangulSBase
		l := hangulLBase + sIdx/hangulNCount
		v := hangulVBase + (sIdx%hangulNCount)/hangulTCount
		t := sIdx % hangulTCount
		dst = append(dst, l, v)
		if t > 0 {
			dst = append(dst, hangulTBase+t)
		}
		return dst
	}
	var buf [utf8.UTFMax]byte
	n := utf8.EncodeRune(buf[:], r)
	decomp := norm.NFD.Properties(buf[:n]).Decomposition()
	if len(decomp) == 0 {
		return append(dst, r)
	}
	for len(decomp) > 0 {
		dr, sz := utf8.DecodeRune(decomp)
		dst = append(dst, dr)
		decomp = decomp[sz:]
	}
	return dst
}

func runeCCC(r rune) uint8 {
	if r < utf8.RuneSelf {
		return 0
	}
	var buf [utf8.UTFMax]byte
	n := utf8.EncodeRune(buf[:], r)
	return norm.NFD.Properties(buf[:n]).CCC()
}

// canonicalOrderRunes applies the exact UAX #15 Canonical Ordering Algorithm
// without Go norm's 30-non-starter stream-safe CGJ insertion, matching JS/ICU.
func canonicalOrderRunes(cps []rune) {
	for i := 0; i < len(cps); {
		if runeCCC(cps[i]) == 0 {
			i++
			continue
		}
		start := i
		for i < len(cps) && runeCCC(cps[i]) != 0 {
			i++
		}
		for j := start + 1; j < i; j++ {
			cur := cps[j]
			curCCC := runeCCC(cur)
			k := j - 1
			for k >= start && runeCCC(cps[k]) > curCCC {
				cps[k+1] = cps[k]
				k--
			}
			cps[k+1] = cur
		}
	}
}

func canonicalComposePair(starter, ch rune) (rune, bool) {
	if starter < utf8.RuneSelf && ch < utf8.RuneSelf {
		return 0, false
	}
	var src [2 * utf8.UTFMax]byte
	n := utf8.EncodeRune(src[:], starter)
	n += utf8.EncodeRune(src[n:], ch)
	var dst [2 * utf8.UTFMax]byte
	out := norm.NFC.Append(dst[:0], src[:n]...)
	r, sz := utf8.DecodeRune(out)
	if sz == len(out) {
		return r, true
	}
	return 0, false
}

func canonicalNFDRunes(cps []rune) []rune {
	if isASCIIRunes(cps) {
		return cps
	}
	nfd := make([]rune, 0, len(cps))
	for _, r := range cps {
		nfd = appendCanonicalDecomp(nfd, r)
	}
	canonicalOrderRunes(nfd)
	return nfd
}

const streamSafeNonStarterLimit = 30

func hasStreamSafeOverflow(nfd []rune) bool {
	run := 0
	var buf [utf8.UTFMax]byte
	for _, r := range nfd {
		if r < utf8.RuneSelf {
			run = 0
			continue
		}
		n := utf8.EncodeRune(buf[:], r)
		p := norm.NFC.Properties(buf[:n])
		if p.CCC() != 0 || !p.BoundaryBefore() {
			run++
			if run > streamSafeNonStarterLimit {
				return true
			}
		} else {
			run = 0
		}
	}
	return false
}

func canonicalNFCRunes(cps []rune) []rune {
	if isASCIIRunes(cps) {
		return cps
	}
	nfd := canonicalNFDRunes(cps)
	if !hasStreamSafeOverflow(nfd) {
		// Safe single-pass norm.NFC: no segment can exceed Go norm's 30-mark CGJ limit.
		src := make([]byte, 0, len(nfd)*2)
		for _, r := range nfd {
			src = utf8.AppendRune(src, r)
		}
		dst := norm.NFC.Append(make([]byte, 0, len(src)), src...)
		out := nfd[:0]
		for len(dst) > 0 {
			r, sz := utf8.DecodeRune(dst)
			out = append(out, r)
			dst = dst[sz:]
		}
		return out
	}
	out := nfd[:0]
	starterIdx := -1
	var lastCCC uint8
	for _, r := range nfd {
		ccc := runeCCC(r)
		if starterIdx >= 0 && r >= utf8.RuneSelf && (lastCCC == 0 || lastCCC < ccc) {
			if composed, ok := canonicalComposePair(out[starterIdx], r); ok {
				out[starterIdx] = composed
				continue
			}
		}
		out = append(out, r)
		if ccc == 0 {
			starterIdx = len(out) - 1
			lastCCC = 0
		} else {
			lastCCC = ccc
		}
	}
	return out
}

// CanonicalNFD returns pure UAX #15 NFD (Unicode 17.0.0) without Go norm's
// 30-non-starter stream-safe U+034F CGJ insertion, matching JS String.prototype.normalize.
func CanonicalNFD(s string) string {
	if isASCIIString(s) {
		return s
	}
	nfd := make([]rune, 0, len(s))
	for _, r := range s {
		nfd = appendCanonicalDecomp(nfd, r)
	}
	canonicalOrderRunes(nfd)
	return string(nfd)
}

// CanonicalNFC returns pure UAX #15 NFC (Unicode 17.0.0) without Go norm's
// 30-non-starter stream-safe U+034F CGJ insertion, matching JS String.prototype.normalize.
func CanonicalNFC(s string) string {
	if isASCIIString(s) {
		return s
	}
	return string(canonicalNFCRunes([]rune(s)))
}

// ContributorDedupKey builds the canonical caseless deduplication key shared
// with the TypeScript client. It applies pure UAX #15 normalization (no stream-safe
// CGJ insertion) and full case folding (CaseFolding.txt statuses C + F) in the
// Unicode D145 NFD -> CaseFold -> NFD shape, with one intentional compatibility
// deviation from strict D145: NFC precomposition runs first so U+0130 (and
// canonically equivalent I+U+0307) hits the pinned U+0130 -> 'i' override.
func ContributorDedupKey(name string) string {
	folded := FoldCaseFull(CanonicalNFC(name))
	return CanonicalNFD(FoldCaseFull(CanonicalNFD(folded)))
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
// are contextually valid shaping joiners (Unicode Chapter 9 cursive ZWNJ and
// two-sided or single-sided cursive ZWJ, Indic virama half-form/chillu/conjuncts,
// UTS #51 emoji ZWJ), official UTS #51
// variation sequences (VS15/VS16), or complete RGI emoji tag sequences.
// Unattached leading combining marks and non-shaping controls are pruned both
// before and after rune truncation so invisible padding cannot bypass exclusion
// or deduplication.
const maxContributorNFCExpansion = 4

func CleanContributorName(raw string) string {
	limit := ContributorThanks.MaxRunes
	cps := trimContributorEdges(pruneContributorControls(collectContributorRunes(raw, limit*maxContributorNFCExpansion)))
	nfc := canonicalNFCRunes(cps)
	if len(cps) > limit || len(nfc) > limit {
		cps = trimContributorEdges(pruneContributorControls(nfc))
		if len(cps) > limit {
			cps = trimContributorEdges(pruneContributorControls(truncateContributor(cps, limit)))
		}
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
			if count == 0 {
				cps = cps[:0]
			}
			pendingSpace = count > 0
			attachable = false
		case props&contributorProps.ignorable != 0:
			// A leading ZWJ may force the following letter into its joined form.
			// Admit it as a candidate so pruning can keep or clean it by context.
			if (attachable && contributorControlCandidate(cps, r)) ||
				(len(cps) == 0 && r == contributorJoinZWJ) {
				cps = append(cps, r)
			}
		case count == 0 && isContributorEdgeSeparator(r):
			cps = cps[:0]
		case props&contributorProps.combiningMark == 0 || attachable:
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
		return joiner == contributorJoinZWJ && isContributorCursiveZWJ(cps, i)
	}
	if isContributorIndicJoin(cps, i, joiner) {
		return true
	}
	if joiner == contributorJoinZWJ {
		return (i+1 < len(cps) && isContributorEmojiJoin(cps, i)) || isContributorCursiveZWJ(cps, i)
	}
	if i+1 >= len(cps) {
		return false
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

// isContributorCursiveZWJ preserves cursive ZWJ that changes a neighbor's joining
// form (Unicode 17 Chapter 9). With both nearest non-transparent neighbors present
// ({L,R,D,C}), they must not already join each other and at least one side has a
// joining glyph form ({L,D} or {R,D}) that connects to ZWJ (Type C) -- e.g.
// DAL + [T*] + ZWJ + BEH. A single-sided ZWJ is valid only at the boundary of the
// joining context: {L,D} before a trailing ZWJ (BEH + ZWJ), or {R,D} after a
// leading ZWJ (ZWJ + BEH, ZWJ + DAL). Wrong-direction forms (R-only DAL + ZWJ),
// ordinary/whitespace/separator/tatweel neighbors and lone controls are cleaned.
// Adjacent ZWJs are one control run: only its first ZWJ is considered, so a
// duplicate never survives as an extra control and is removed with the run if
// the single-control context is not a shaping one.
func isContributorCursiveZWJ(cps []rune, i int) bool {
	if i > 0 && cps[i-1] == contributorJoinZWJ {
		return false
	}
	rightProps, hasRight := contributorCursiveRightProps(cps, i)
	leftProps, hasLeft := contributorBaseLeftProps(cps, i, contributorProps.joinTransparent)
	if !hasLeft && !hasRight {
		return false
	}
	if (hasLeft && leftProps&contributorProps.cursive == 0) ||
		(hasRight && rightProps&contributorProps.cursive == 0) {
		return false
	}
	leftCanJoin := hasLeft && leftProps&contributorProps.canJoinLeft != 0
	rightCanJoin := hasRight && rightProps&contributorProps.canJoinRight != 0
	if hasLeft && hasRight && leftCanJoin && rightCanJoin {
		return false
	}
	return (!leftCanJoin && rightProps&contributorProps.joiningRight != 0) ||
		(!rightCanJoin && leftProps&contributorProps.joiningLeft != 0)
}

// isContributorCursiveZWNJ preserves cursive ZWNJ when the nearest non-transparent
// neighbors would otherwise join ({L,D,C} before {R,D,C}) and at least one side has
// a joining glyph form ({L,D} or {R,D}) changed by breaking the join.
func isContributorCursiveZWNJ(cps []rune, i int) bool {
	rightProps, _ := contributorBaseRightProps(cps, i, contributorProps.joinTransparent)
	if rightProps&contributorProps.canJoinRight == 0 {
		return false
	}
	leftProps, _ := contributorBaseLeftProps(cps, i, contributorProps.joinTransparent)
	if leftProps&contributorProps.canJoinLeft == 0 {
		return false
	}
	return leftProps&contributorProps.joiningLeft != 0 || rightProps&contributorProps.joiningRight != 0
}

// contributorBaseLeftProps scans left from i skipping transparent runes in skipMask
// and returns the property mask of the first remaining rune and whether one exists.
func contributorBaseLeftProps(cps []rune, i, skipMask int) (int, bool) {
	for j := i - 1; j >= 0; j-- {
		props := contributorProp(cps[j])
		if props&skipMask != 0 {
			continue
		}
		return props, true
	}
	return 0, false
}

// contributorBaseRightProps scans right from i skipping transparent runes in skipMask
// and returns the property mask of the first remaining rune and whether one exists.
func contributorBaseRightProps(cps []rune, i, skipMask int) (int, bool) {
	for j := i + 1; j < len(cps); j++ {
		props := contributorProp(cps[j])
		if props&skipMask != 0 {
			continue
		}
		return props, true
	}
	return 0, false
}

// contributorCursiveRightProps skips the rest of an adjacent ZWJ run, then any
// transparent marks, and returns the nearest right joining neighbor and whether
// one exists. A real boundary (no neighbor) is distinct from a non-cursive one.
func contributorCursiveRightProps(cps []rune, i int) (int, bool) {
	j := i + 1
	for j < len(cps) && cps[j] == contributorJoinZWJ {
		j++
	}
	for ; j < len(cps); j++ {
		props := contributorProp(cps[j])
		if props&contributorProps.joinTransparent != 0 {
			continue
		}
		return props, true
	}
	return 0, false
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
