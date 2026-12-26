package httpclient

import (
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"
)

func Proxy(req *http.Request) (*url.URL, error) {
	if isLANHost(req.URL.Hostname()) {
		return nil, nil
	}
	return http.ProxyFromEnvironment(req)
}

func NewTransport() *http.Transport {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = Proxy
	return transport
}

func NewClient(timeout time.Duration) *http.Client {
	return &http.Client{Transport: NewTransport(), Timeout: timeout}
}

// IsLANHost reports whether the host uses the direct LAN/loopback route.
// Gateway source validation reuses the same rule as the transport proxy.
func IsLANHost(host string) bool {
	return isLANHost(host)
}

func isLANHost(host string) bool {
	if addr, err := netip.ParseAddr(host); err == nil {
		addr = addr.Unmap()
		return addr.IsPrivate() || addr.IsLoopback() || addr.IsLinkLocalUnicast()
	}
	name := strings.TrimSuffix(strings.ToLower(host), ".")
	if name == "" {
		return false
	}
	return !strings.Contains(name, ".") || strings.HasSuffix(name, ".local")
}
