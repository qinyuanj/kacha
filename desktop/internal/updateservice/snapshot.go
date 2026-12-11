package updateservice

import "time"

type Phase string

const (
	PhaseDisabled    Phase = "disabled"
	PhaseIdle        Phase = "idle"
	PhaseChecking    Phase = "checking"
	PhaseUpToDate    Phase = "up_to_date"
	PhaseAvailable   Phase = "available"
	PhaseDownloading Phase = "downloading"
	PhaseReady       Phase = "ready"
	PhaseInstalling  Phase = "installing"
	PhaseError       Phase = "error"
)

type Snapshot struct {
	Phase       Phase     `json:"phase"`
	Current     string    `json:"current"`
	Version     string    `json:"version"`
	Notes       string    `json:"notes"`
	PageURL     string    `json:"page_url"`
	Downloaded  int64     `json:"downloaded"`
	Total       int64     `json:"total"`
	Verified    bool      `json:"verified"`
	Installable bool      `json:"installable"`
	Error       string    `json:"error"`
	CheckedAt   time.Time `json:"checked_at"`
}
