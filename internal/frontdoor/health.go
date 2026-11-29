package frontdoor

import (
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"time"
)

const HealthPath = "/lanternd/health"

const upstreamHealthTimeout = 3 * time.Second

type healthReport struct {
	OK       bool           `json:"ok"`
	Lanternd string         `json:"lanternd"`
	Upstream upstreamHealth `json:"upstream"`
}

type upstreamHealth struct {
	OK     bool   `json:"ok"`
	Status int    `json:"status,omitempty"`
	Error  string `json:"error,omitempty"`
}

type health struct {
	client *http.Client
	target string
}

func newHealth(upstream *url.URL, transport http.RoundTripper) *health {
	return &health{
		client: &http.Client{
			Transport: transport,
			Timeout:   upstreamHealthTimeout,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
		target: upstream.JoinPath("/api/health").String(),
	}
}

func (h *health) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !healthMethod(w, r) {
		return
	}
	upstream := h.check(r)
	report := healthReport{OK: upstream.OK, Lanternd: "running", Upstream: upstream}
	status := http.StatusOK
	if !upstream.OK {
		status = http.StatusServiceUnavailable
	}
	writeJSON(w, status, report)
}

func healthMethod(w http.ResponseWriter, r *http.Request) bool {
	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		return true
	}
	w.Header().Set("Allow", "GET, HEAD")
	writeError(w, http.StatusMethodNotAllowed, "Use GET for the health check.")
	return false
}

type standaloneHealth struct{}

func (*standaloneHealth) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if healthMethod(w, r) {
		writeJSON(w, http.StatusOK, struct {
			OK       bool   `json:"ok"`
			Lanternd string `json:"lanternd"`
		}{true, "running"})
	}
}

func standaloneAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet && nodePathname(r) == "/api/health" {
		writeJSON(w, http.StatusOK, struct {
			OK bool `json:"ok"`
		}{true})
		return
	}
	writeError(w, http.StatusNotFound, "Unknown endpoint.")
}

func (h *health) check(r *http.Request) upstreamHealth {
	request, err := http.NewRequestWithContext(r.Context(), http.MethodGet, h.target, nil)
	if err != nil {
		return upstreamHealth{Error: "invalid upstream address"}
	}
	response, err := h.client.Do(request)
	if err != nil {
		if isTimeout(err) {
			return upstreamHealth{Error: "timed out"}
		}
		return upstreamHealth{Error: "unreachable"}
	}
	defer response.Body.Close()
	var body struct {
		OK bool `json:"ok"`
	}
	decodeErr := json.NewDecoder(io.LimitReader(response.Body, 4096)).Decode(&body)
	if response.StatusCode != http.StatusOK || decodeErr != nil || !body.OK {
		return upstreamHealth{Status: response.StatusCode, Error: "unhealthy answer"}
	}
	return upstreamHealth{OK: true, Status: response.StatusCode}
}
