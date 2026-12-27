package contracts

import (
	"strings"
	"testing"
	"unicode/utf8"
)

func TestUnicodeCaseFoldingTable(t *testing.T) {
	if UnicodeCaseFolding.UnicodeVersion != "17.0.0" {
		t.Fatalf("UnicodeVersion = %q, want 17.0.0", UnicodeCaseFolding.UnicodeVersion)
	}
	if UnicodeCaseFolding.License != "Unicode-3.0" {
		t.Fatalf("License = %q, want Unicode-3.0", UnicodeCaseFolding.License)
	}
	if UnicodeCaseFolding.FullEntryCount != 103 {
		t.Fatalf("FullEntryCount = %d, want 103", UnicodeCaseFolding.FullEntryCount)
	}
	simpleCases := []struct {
		name string
		in   string
		want string
	}{
		{name: "ascii", in: "Alice-ART", want: "alice-art"},
		{name: "greek-sigma", in: "Σσς", want: "σσσ"},
		{name: "turkish-dotted-i", in: "\u0130STANBUL", want: "istanbul"},
		{name: "simple-sharp-s-stays-1to1", in: "Straße\u1E9E", want: "straßeß"},
		{name: "simple-ligature-stays-1to1", in: "\uFB00\uFB01", want: "\uFB00\uFB01"},
		{name: "unicode-17-a7ce", in: "\uA7CE\uA7CF", want: "\uA7CF\uA7CF"},
		{name: "astral-deseret", in: "\U00010400", want: "\U00010428"},
		{name: "unmapped-unchanged", in: "画师🎨\U000E0001", want: "画师🎨\U000E0001"},
	}
	for _, tc := range simpleCases {
		t.Run("simple/"+tc.name, func(t *testing.T) {
			if got := FoldCase(tc.in); got != tc.want {
				t.Fatalf("FoldCase(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
	fullCases := []struct {
		name string
		in   string
		want string
	}{
		{name: "sharp-s-strasse", in: "Straße", want: "strasse"},
		{name: "capital-sharp-s", in: "STRA\u1E9EE", want: "strasse"},
		{name: "ligatures", in: "\uFB00\uFB01\uFB05", want: "fffist"},
		{name: "turkish-dotted-i-compat", in: "\u0130STANBUL", want: "istanbul"},
		{name: "greek-sigma", in: "Σσς", want: "σσσ"},
		{name: "unicode-17-a7ce", in: "\uA7CE\uA7CF", want: "\uA7CF\uA7CF"},
		{name: "non-nfkc-unchanged", in: "Ａx²", want: "ａx²"},
	}
	for _, tc := range fullCases {
		t.Run("full/"+tc.name, func(t *testing.T) {
			if got := FoldCaseFull(tc.in); got != tc.want {
				t.Fatalf("FoldCaseFull(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}

func TestCanonicalNormalizationAndBoundaryParity(t *testing.T) {
	s1 := "a" + strings.Repeat("\u0305", 30) + "\u0316"
	s2 := "a\u0316" + strings.Repeat("\u0305", 30)
	if got1, got2 := CanonicalNFD(s1), CanonicalNFD(s2); got1 != got2 || strings.ContainsRune(got1, '\u034F') {
		t.Fatalf("CanonicalNFD stream-safe mismatch: len1=%d len2=%d eq=%v hasCGJ=%v", utf8.RuneCountInString(got1), utf8.RuneCountInString(got2), got1 == got2, strings.ContainsRune(got1, '\u034F'))
	}
	if got1, got2 := CanonicalNFC(s1), CanonicalNFC(s2); got1 != got2 || strings.ContainsRune(got1, '\u034F') {
		t.Fatalf("CanonicalNFC stream-safe mismatch: len1=%d len2=%d eq=%v hasCGJ=%v", utf8.RuneCountInString(got1), utf8.RuneCountInString(got2), got1 == got2, strings.ContainsRune(got1, '\u034F'))
	}
	if got := CanonicalNFD("각"); got != "\u1100\u1161\u11A8" {
		t.Fatalf("CanonicalNFD(Hangul) = %x, want 1100 1161 11A8", []rune(got))
	}
	if got := CanonicalNFC("\u1100\u1161\u11A8"); got != "각" {
		t.Fatalf("CanonicalNFC(Hangul Jamo) = %q, want 각", got)
	}
	if got := CanonicalNFC("\u0CC6\u0CC2\u0CD5"); got != "\u0CCB" {
		t.Fatalf("CanonicalNFC(Kannada multi-starter) = %x, want 0CCB", []rune(got))
	}
	if got := CanonicalNFC("e\u0316\u0302\u0301"); got != "\u1EBF\u0316" {
		t.Fatalf("CanonicalNFC(multi-mark) = %x, want 1EBF 0316", []rune(got))
	}
	a31 := strings.Repeat("A", 31)
	pre := CleanContributorName(a31 + "\u00E9")
	dec := CleanContributorName(a31 + "e\u0301")
	if pre != dec || utf8.RuneCountInString(dec) != ContributorThanks.MaxRunes {
		t.Fatalf("32-rune boundary mismatch: pre=%q dec=%q runes=%d", pre, dec, utf8.RuneCountInString(dec))
	}
	if CleanContributorName(dec) != dec {
		t.Fatalf("CleanContributorName not idempotent on %q", dec)
	}
	if ContributorDedupKey("Straße") != ContributorDedupKey("STRASSE") || ContributorDedupKey("I\u0307STANBUL") != ContributorDedupKey("istanbul") {
		t.Fatal("ContributorDedupKey failed full casefold or U+0130 compatibility parity")
	}
}

func TestUnicodeContributorPropsTable(t *testing.T) {
	table := UnicodeContributorProps
	if table.UnicodeVersion != "17.0.0" || table.License != "Unicode-3.0" || len(table.Sources) != 11 {
		t.Fatalf("unexpected metadata: version=%q license=%q sources=%d", table.UnicodeVersion, table.License, len(table.Sources))
	}
	if got := contributorProp('A'); got != 0 {
		t.Fatalf("contributorProp(A) = %d, want 0", got)
	}
	if got := contributorProp(' '); got != contributorProps.whiteSpace {
		t.Fatalf("contributorProp(space) = %d, want white_space", got)
	}
	if got := contributorProp('\u200D'); got != contributorProps.ignorable {
		t.Fatalf("contributorProp(ZWJ) = %d, want ignorable", got)
	}
	if got := contributorProp('\uFE0F'); got != contributorProps.ignorable|contributorProps.vs16 {
		t.Fatalf("contributorProp(VS16) = %d, want ignorable|vs16", got)
	}
	if got := contributorProp('\U000E0067'); got != contributorProps.ignorable|contributorProps.emojiTagSpec {
		t.Fatalf("contributorProp(TAG LATIN SMALL LETTER G) = %d, want ignorable|emoji_tag_spec", got)
	}
	if got := contributorProp('\u0301'); got != contributorProps.combiningMark|contributorProps.joinTransparent {
		t.Fatalf("contributorProp(combining acute) = %d, want combining|join_transparent", got)
	}
	if got := contributorProp('0'); got != contributorProps.keycapBase|contributorProps.evsBase {
		t.Fatalf("contributorProp(0) = %d, want keycap_base|evs_base", got)
	}
	for _, r := range []rune{'\U00013441', '\U00013442'} {
		if got := contributorProp(r); got != contributorProps.whiteSpace {
			t.Fatalf("contributorProp(%U) = %d, want white_space", r, got)
		}
	}
	if got := contributorProp('\u231A'); got&contributorProps.evsBase == 0 {
		t.Fatalf("contributorProp(U+231A) = %d, want evs_base", got)
	}
	if got := contributorProp('\U0001F3A8'); got&contributorProps.evsBase != 0 {
		t.Fatalf("contributorProp(U+1F3A8) = %d, want no evs_base", got)
	}
	if got := contributorProp('\u062F'); got != contributorProps.joiningRight {
		t.Fatalf("contributorProp(DAL U+062F) = %d, want joining_right only", got)
	}
	if got := contributorProp('\u0628'); got != contributorProps.joiningLeft|contributorProps.joiningRight {
		t.Fatalf("contributorProp(BEH U+0628) = %d, want joining_left|joining_right", got)
	}
	if got := contributorProp('\u0640'); got != contributorProps.joinCausing {
		t.Fatalf("contributorProp(TATWEEL U+0640) = %d, want join_causing", got)
	}
	if got := contributorProp('\U0001E94B'); got != contributorProps.joinTransparent {
		t.Fatalf("contributorProp(ADLAM NASALIZATION MARK U+1E94B) = %d, want join_transparent", got)
	}
	for _, r := range []rune{'\U00016FE4', '\U0001D159'} {
		if got := contributorProp(r); got != contributorProps.ignorable {
			t.Fatalf("contributorProp(%U) = %d, want ignorable", r, got)
		}
	}
	if got := contributorProp(-1); got != 0 {
		t.Fatalf("contributorProp(-1) = %d, want 0", got)
	}
	if got := contributorProp(maxUnicodeCodePoint + 1); got != 0 {
		t.Fatalf("contributorProp(out of range) = %d, want 0", got)
	}
}

func TestCleanContributorNameMatchesSharedContract(t *testing.T) {
	if len(ContributorThanks.Cases) == 0 {
		t.Fatal("shared contributor-thanks contract has no parity cases")
	}
	for _, tc := range ContributorThanks.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			if got := CleanContributorName(tc.Raw); got != tc.Want {
				t.Fatalf("CleanContributorName(%q) = %q, want %q", tc.Raw, got, tc.Want)
			}
		})
	}
}

func TestCleanContributorNameOverlongInputsStayLinearAndBounded(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want string
	}{
		{
			name: "many-egyptian-blanks-before-ascii",
			raw:  strings.Repeat("\U00013441\U00013442", 25000) + "A",
			want: "A",
		},
		{
			name: "many-leading-edge-separators-before-ascii",
			raw:  strings.Repeat("、", 50000) + "A",
			want: "A",
		},
		{
			name: "leading-zwj-before-many-edge-separators",
			raw:  "\u200D" + strings.Repeat("、", 50000) + "A",
			want: "A",
		},
		{
			name: "overlong-ascii-truncated",
			raw:  strings.Repeat("A", 100000),
			want: strings.Repeat("A", ContributorThanks.MaxRunes),
		},
		{
			name: "overlong-arabic-harakat-before-zwj",
			raw:  "\u062F" + strings.Repeat("\u064E", 50000) + "\u200D\u0628",
			want: "\u062F" + strings.Repeat("\u064E", ContributorThanks.MaxRunes-1),
		},
		{
			name: "overlong-arabic-zwj-before-50k-harakat-and-beh",
			raw:  "\u062F\u200D" + strings.Repeat("\u064E", 50000) + "\u0628",
			want: "\u062F" + strings.Repeat("\u064E", ContributorThanks.MaxRunes-2),
		},
		{
			name: "overlong-repeated-dal-harakat-zwj-beh",
			raw:  strings.Repeat("\u062F\u064E\u200D\u0628", 10000),
			want: strings.Repeat("\u062F\u064E\u200D\u0628", ContributorThanks.MaxRunes/4),
		},
		{
			name: "overlong-invalid-vs16-run-before-base",
			raw:  "A" + strings.Repeat("\uFE0F", 50000) + "B",
			want: "AB",
		},
		{
			name: "overlong-invalid-vs15-run-before-base",
			raw:  "A" + strings.Repeat("\uFE0E", 50000) + "B",
			want: "AB",
		},
		{
			name: "overlong-emoji-tag-run-after-black-flag",
			raw:  "\U0001F3F4" + strings.Repeat("\U000E0067", 50000) + "\U000E007F",
			want: "\U0001F3F4",
		},
		{
			name: "overlong-decomposed-e-acute-nfc-bounded",
			raw:  strings.Repeat("e\u0301", 25000),
			want: strings.Repeat("\u00E9", ContributorThanks.MaxRunes),
		},
		{
			name: "overlong-combining-marks-bounded",
			raw:  "a" + strings.Repeat("\u0305", 50000) + "\u0316",
			want: "a" + strings.Repeat("\u0305", ContributorThanks.MaxRunes-1),
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := CleanContributorName(tc.raw); got != tc.want {
				t.Fatalf("CleanContributorName(%s) len=%d, want len=%d", tc.name, len(got), len(tc.want))
			}
		})
	}
	// Guard against accidental O(len(raw)) preallocation on overlong whitespace/ASCII names.
	for _, tc := range []struct {
		name     string
		raw      string
		maxBytes int64
	}{
		{name: "egyptian-blanks-200kb", raw: strings.Repeat("\U00013441\U00013442", 25000) + "A", maxBytes: 4096},
		{name: "ascii-100kb", raw: strings.Repeat("A", 100000), maxBytes: 4096},
		{name: "zwj-50k-harakat-beh", raw: "\u062F\u200D" + strings.Repeat("\u064E", 50000) + "\u0628", maxBytes: 4096},
		{name: "joiner-run", raw: "A" + strings.Repeat("\u200D\u200C", 25000) + "B", maxBytes: 4096},
		{name: "tag-50k-after-black-flag", raw: "\U0001F3F4" + strings.Repeat("\U000E0067", 50000) + "\U000E007F", maxBytes: 4096},
		{name: "decomposed-e-acute-50k", raw: strings.Repeat("e\u0301", 25000), maxBytes: 4096},
		{name: "combining-0305-50k-0316", raw: "a" + strings.Repeat("\u0305", 50000) + "\u0316", maxBytes: 4096},
	} {
		t.Run("alloc-bound/"+tc.name, func(t *testing.T) {
			res := testing.Benchmark(func(b *testing.B) {
				b.ReportAllocs()
				for i := 0; i < b.N; i++ {
					_ = CleanContributorName(tc.raw)
				}
			})
			if got := res.AllocedBytesPerOp(); got > tc.maxBytes {
				t.Fatalf("CleanContributorName(%s) allocated %d B/op, want <= %d B/op", tc.name, got, tc.maxBytes)
			}
		})
	}
}
