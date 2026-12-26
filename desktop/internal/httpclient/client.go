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

var cgnatPrefix = netip.MustParsePrefix("100.64.0.0/10")

// IsLANHost reports whether the host uses the direct LAN/loopback route.
// Gateway source validation reuses the same rule as the transport proxy.
func IsLANHost(host string) bool {
	return isLANHost(host)
}

func isNumericHostLabel(label string) bool {
	if label == "" {
		return false
	}
	if strings.HasPrefix(label, "0x") && len(label) > 2 {
		for i := 2; i < len(label); i++ {
			c := label[i]
			if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
				return false
			}
		}
		return true
	}
	for i := 0; i < len(label); i++ {
		if label[i] < '0' || label[i] > '9' {
			return false
		}
	}
	return true
}

func isLANHost(host string) bool {
	raw := strings.TrimSpace(host)
	if strings.HasPrefix(raw, "[") && strings.HasSuffix(raw, "]") {
		raw = raw[1 : len(raw)-1]
	}
	if addr, err := netip.ParseAddr(raw); err == nil {
		addr = addr.Unmap()
		return addr.IsPrivate() || addr.IsLoopback() || addr.IsLinkLocalUnicast() || cgnatPrefix.Contains(addr)
	}
	name := strings.TrimSuffix(strings.ToLower(raw), ".")
	if name == "" || strings.ContainsAny(name, ": \t\r\n") || strings.HasPrefix(name, ".") || strings.Contains(name, "..") {
		return false
	}
	if name == "localhost" || strings.HasSuffix(name, ".localhost") || strings.HasSuffix(name, ".local") {
		return true
	}
	return !strings.Contains(name, ".") && !isNumericHostLabel(name)
}
