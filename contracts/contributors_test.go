package contracts

import "testing"

func TestUnicodeCaseFoldingTable(t *testing.T) {
	if UnicodeCaseFolding.UnicodeVersion != "17.0.0" {
		t.Fatalf("UnicodeVersion = %q, want 17.0.0", UnicodeCaseFolding.UnicodeVersion)
	}
	if UnicodeCaseFolding.License != "Unicode-3.0" {
		t.Fatalf("License = %q, want Unicode-3.0", UnicodeCaseFolding.License)
	}
	cases := []struct {
		name string
		in   string
		want string
	}{
		{name: "ascii", in: "Alice-ART", want: "alice-art"},
		{name: "greek-sigma", in: "Σσς", want: "σσσ"},
		{name: "turkish-dotted-i", in: "\u0130STANBUL", want: "istanbul"},
		{name: "unicode-17-a7ce", in: "\uA7CE\uA7CF", want: "\uA7CF\uA7CF"},
		{name: "astral-deseret", in: "\U00010400", want: "\U00010428"},
		{name: "unmapped-unchanged", in: "画师🎨\U000E0001", want: "画师🎨\U000E0001"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := FoldCase(tc.in); got != tc.want {
				t.Fatalf("FoldCase(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}

func TestUnicodeContributorPropsTable(t *testing.T) {
	table := UnicodeContributorProps
	if table.UnicodeVersion != "17.0.0" || table.License != "Unicode-3.0" || len(table.Sources) != 7 {
		t.Fatalf("unexpected metadata: version=%q license=%q sources=%d", table.UnicodeVersion, table.License, len(table.Sources))
	}
	if table.IntervalCount != len(table.Intervals) || len(table.Intervals) == 0 {
		t.Fatalf("interval_count=%d len(intervals)=%d", table.IntervalCount, len(table.Intervals))
	}
	if got := contributorProp('A'); got != 0 {
		t.Fatalf("contributorProp(A) = %d, want 0", got)
	}
	if got := contributorProp(' '); got != contributorPropWhiteSpace {
		t.Fatalf("contributorProp(space) = %d, want white_space", got)
	}
	if got := contributorProp('\u200D'); got != contributorPropIgnorable {
		t.Fatalf("contributorProp(ZWJ) = %d, want ignorable", got)
	}
	if got := contributorProp('\uFE0F'); got != contributorPropIgnorable|contributorPropVS16 {
		t.Fatalf("contributorProp(VS16) = %d, want ignorable|vs16", got)
	}
	if got := contributorProp('\u0301'); got != contributorPropCombiningMark|contributorPropNonspacingMark {
		t.Fatalf("contributorProp(combining acute) = %d, want combining|nonspacing", got)
	}
	if got := contributorProp('0'); got&contributorPropKeycapBase == 0 {
		t.Fatalf("contributorProp(0) = %d, want keycap_base", got)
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

func TestCleanContributorNameDropsInvisibleOnlyAndTrailingControls(t *testing.T) {
	for _, raw := range []string{"\uFE0F", "\uFE0F\uFE0F\uFE0F", "\u200D", "\u200C", "\u3164", "\u0301", " \uFE0F \u200D "} {
		if got := CleanContributorName(raw); got != "" {
			t.Fatalf("CleanContributorName(%q) = %q, want empty", raw, got)
		}
	}
	if got := CleanContributorName("覃远杰\u200D"); got != "覃远杰" {
		t.Fatalf("CleanContributorName(覃远杰+ZWJ) = %q, want 覃远杰", got)
	}
	if got := CleanContributorName("Alice\u200D"); got != "Alice" {
		t.Fatalf("CleanContributorName(Alice+ZWJ) = %q, want Alice", got)
	}
}
