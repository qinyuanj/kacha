package contracts

import (
	_ "embed"
	"encoding/json"
)

//go:embed contributor-thanks.json
var contributorThanksJSON []byte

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
// truncation limit and edge separators shared between Go and TypeScript.
type ContributorThanksPolicy struct {
	MaxRunes       int                          `json:"max_runes"`
	EdgeSeparators string                       `json:"edge_separators"`
	Cases          []ContributorThanksCase      `json:"cases"`
	DedupCases     []ContributorThanksDedupCase `json:"dedup_cases"`
}

// ContributorThanks holds the parsed shared policy embedded from contributor-thanks.json.
var ContributorThanks = mustLoadContributorThanks()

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
