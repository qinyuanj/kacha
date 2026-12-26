package gateway

// Bound is the page-facing Gateway service. It intentionally exposes neither
// plaintext key reads nor the internal diagnostic secret enumerator.
type Bound struct {
	svc *Service
}

func NewBound(svc *Service) *Bound {
	return &Bound{svc: svc}
}

func (b *Bound) HasApiKey(sourcePrefix string) (bool, error) {
	return b.svc.HasApiKey(sourcePrefix)
}

func (b *Bound) WriteApiKeyForSource(sourcePrefix, key string) error {
	return b.svc.WriteApiKeyForSource(sourcePrefix, key)
}

func (b *Bound) DeleteApiKeyForSource(sourcePrefix string) error {
	return b.svc.DeleteApiKeyForSource(sourcePrefix)
}

func (b *Bound) ApplySourceSettings(req SourceSettingsRequest) (SourceSettingsResult, error) {
	return b.svc.ApplySourceSettings(req)
}

func (b *Bound) RequestForSource(url, method string, headers map[string]string, body, sourcePrefix, draftApiKey string) (Response, error) {
	return b.svc.RequestForSource(url, method, headers, body, sourcePrefix, draftApiKey)
}

func (b *Bound) Request(url, method string, headers map[string]string, body string) (Response, error) {
	return b.svc.Request(url, method, headers, body)
}

func (b *Bound) DownloadToFile(req DownloadRequest) DownloadOutcome {
	return b.svc.DownloadToFile(req)
}

func (b *Bound) CancelDownload(downloadID string) bool {
	return b.svc.CancelDownload(downloadID)
}
