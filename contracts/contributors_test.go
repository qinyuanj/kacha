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
