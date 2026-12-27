package contracts

import (
	_ "embed"
	"encoding/json"
	"strings"
)

//go:embed contributor-thanks.json
var contributorThanksJSON []byte

//go:embed unicode-case-folding.json
var unicodeCaseFoldingJSON []byte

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
// truncation limit, edge separators, and preserved Unicode join controls shared
// between Go and TypeScript.
type ContributorThanksPolicy struct {
	MaxRunes              int                          `json:"max_runes"`
	EdgeSeparators        string                       `json:"edge_separators"`
	PreservedJoinControls string                       `json:"preserved_join_controls"`
	Cases                 []ContributorThanksCase      `json:"cases"`
	DedupCases            []ContributorThanksDedupCase `json:"dedup_cases"`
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

// ContributorThanks holds the parsed shared policy embedded from contributor-thanks.json.
var ContributorThanks = mustLoadContributorThanks()

// UnicodeCaseFolding holds the parsed metadata and compact table embedded from unicode-case-folding.json.
var UnicodeCaseFolding, unicodeCaseFoldingMap = mustLoadUnicodeCaseFolding()

func mustLoadContributorThanks() ContributorThanksPolicy {
	var p ContributorThanksPolicy
	if err := json.Unmarshal(contributorThanksJSON, &p); err != nil {
		panic("contracts: invalid contributor-thanks.json: " + err.Error())
	}
	if p.MaxRunes <= 0 || p.EdgeSeparators == "" || p.PreservedJoinControls == "" {
		panic("contracts: contributor-thanks.json missing required fields")
	}
	return p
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
