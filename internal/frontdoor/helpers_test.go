package frontdoor

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"sync"
	"testing"

	"lantern/internal/config"
	"lantern/internal/origin"
)

const testLimit = 64 << 10

type seenRequest struct {
	method string
	host   string
	uri    string
	header http.Header
	body   []byte
	err    error
}

type recordingUpstream struct {
	mu       sync.Mutex
	requests []seenRequest
	respond  http.HandlerFunc
}

func (u *recordingUpstream) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(r.Body)
	u.mu.Lock()
	u.requests = append(u.requests, seenRequest{method: r.Method, host: r.Host, uri: r.RequestURI, header: r.Header.Clone(), body: body, err: err})
	u.mu.Unlock()
	if u.respond != nil {
		u.respond(w, r)
		return
	}
	w.WriteHeader(http.StatusOK)
}

func (u *recordingUpstream) last(t *testing.T) seenRequest {
	t.Helper()
	u.mu.Lock()
	defer u.mu.Unlock()
	if len(u.requests) == 0 {
		t.Fatal("the upstream received no request")
	}
	return u.requests[len(u.requests)-1]
}

func (u *recordingUpstream) count() int {
	u.mu.Lock()
	defer u.mu.Unlock()
	return len(u.requests)
}

func quietLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func testConfig(t *testing.T, upstream string) config.Config {
	t.Helper()
	target, err := url.Parse(upstream)
	if err != nil {
		t.Fatal(err)
	}
	return config.Config{Listen: "127.0.0.1:0", Upstream: target, MaxBodyBytes: testLimit}
}

func publicHTTPS(cfg *config.Config) {
	cfg.PublicOrigin = origin.Origin{Scheme: "https", Host: "lantern.example.org"}
	cfg.TrustedProxies = []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}
}

func frontFor(t *testing.T, upstream http.Handler, adjust ...func(*config.Config)) (*httptest.Server, *httptest.Server) {
	t.Helper()
	back := httptest.NewServer(upstream)
	t.Cleanup(back.Close)
	cfg := testConfig(t, back.URL)
	for _, change := range adjust {
		change(&cfg)
	}
	front := cappedServer(New(Options{Config: cfg, Logger: quietLogger()}))
	t.Cleanup(front.Close)
	return front, back
}

func cappedServer(handler http.Handler) *httptest.Server {
	front := httptest.NewUnstartedServer(handler)
	front.Listener = LimitConnections(front.Listener, 256)
	front.Config.ConnContext = connectionContext
	front.Start()
	return front
}

func mustRequest(t *testing.T, method, target string, body io.Reader) *http.Request {
	t.Helper()
	request, err := http.NewRequest(method, target, body)
	if err != nil {
		t.Fatal(err)
	}
	return request
}

func send(t *testing.T, request *http.Request) (*http.Response, []byte) {
	t.Helper()
	response, err := http.DefaultTransport.RoundTrip(request)
	if err != nil {
		t.Fatalf("%s %s: %v", request.Method, request.URL, err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatalf("reading %s %s: %v", request.Method, request.URL, err)
	}
	return response, body
}

func expectErrorBody(t *testing.T, response *http.Response, body []byte, status int, message string) {
	t.Helper()
	if response.StatusCode != status {
		t.Fatalf("status %d, want %d (body %q)", response.StatusCode, status, body)
	}
	if got := response.Header.Get("Content-Type"); got != "application/json" {
		t.Fatalf("content type %q, want application/json", got)
	}
	want := `{"error":"` + message + `"}`
	if string(body) != want {
		t.Fatalf("body %s, want %s", body, want)
	}
}
