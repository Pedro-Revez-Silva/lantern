package routes

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/config"
	"lantern/internal/frontdoor"
)

func TestCountedHistoryRoutesShareTheNativeWindow(t *testing.T) {
	f := newFixture(t)
	start := time.UnixMilli(now)
	current := start
	var mu sync.Mutex
	clock := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return current
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	kernel := api.NewKernel(api.Options{Store: f.store, Clock: clock, Logger: logger})
	t.Cleanup(kernel.Close)
	router, _, err := api.NewRouter(t.Context(), kernel, historyExportRoutes(), api.Selection{All: true})
	if err != nil {
		t.Fatal(err)
	}

	const marker = "X-Lantern-Counted-Rate-Limit"
	const secretHeader = "X-Lantern-Internal-Proxy-Secret"
	const secret = "0123456789abcdef0123456789abcdef"
	const path = "/api/history-export"
	node := api.NewRateLimiter(clock)
	standalone := api.NewRateLimiter(clock)
	var forwarded, secrets []string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		forwarded = append(forwarded, r.Header.Get(marker))
		secrets = append(secrets, r.Header.Get(secretHeader))
		mu.Unlock()
		if r.URL.Path != path {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.Header.Get(marker) != "history-export" && node.Hit("device", 6) != nil {
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(upstream.Close)
	target, _ := url.Parse(upstream.URL)
	handler := frontdoor.New(frontdoor.Options{Config: config.Config{Upstream: target, InternalProxySecret: secret, MaxBodyBytes: 1 << 20}, Native: router, Logger: logger})

	send := func(method, path, spoof, profile string) int {
		r := httptest.NewRequest(method, "http://lantern.test"+path, nil)
		r.Header.Set("Cookie", "lantern_device="+ownerToken)
		if spoof != "" {
			r.Header.Set(marker, spoof)
			r.Header.Set(secretHeader, secret)
		}
		if profile != "" {
			r.Header.Set("X-Lantern-Profile", profile)
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w.Code
	}
	step := func(elapsed time.Duration, method string, want int) {
		t.Helper()
		mu.Lock()
		current = start.Add(elapsed)
		mu.Unlock()
		reference := http.StatusOK
		if method != http.MethodGet {
			reference = http.StatusNotFound
		}
		if standalone.Hit("device", 6) != nil {
			reference = http.StatusTooManyRequests
		}
		if reference != want {
			t.Fatalf("reference %s at %s = %d, want %d", method, elapsed, reference, want)
		}
		if got := send(method, path, "", ""); got != reference {
			t.Errorf("%s at %s = %d, Node alone gives %d", method, elapsed, got, reference)
		}
	}

	step(0, http.MethodGet, 200)
	for range 5 {
		step(10*time.Second, http.MethodHead, 404)
	}
	step(11*time.Second, http.MethodHead, 429)
	step(time.Minute, http.MethodGet, 429)
	for range 4 {
		step(time.Minute+time.Millisecond, http.MethodHead, 404)
	}
	for range 2 {
		step(time.Minute+time.Millisecond, http.MethodGet, 200)
	}
	step(time.Minute+time.Millisecond, http.MethodHead, 429)
	if got := send(http.MethodHead, path, "", "no-longer-selected"); got != 409 {
		t.Errorf("stale selection returned %d, want 409", got)
	}
	if got := send(http.MethodGet, "/api/upstream-only", "history-export", ""); got != 204 {
		t.Errorf("uncounted request returned %d", got)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(forwarded) != 10 {
		t.Fatalf("upstream got %d requests, want 9 counted and 1 ordinary", len(forwarded))
	}
	for _, value := range secrets[:9] {
		if value != secret {
			t.Errorf("counted request carried secret %q", value)
		}
	}
	if secrets[9] != "" {
		t.Errorf("upstream received a client-supplied secret %q", secrets[9])
	}
	for _, value := range forwarded[:9] {
		if value != "history-export" {
			t.Errorf("counted request carried %q", value)
		}
	}
	if forwarded[9] != "" {
		t.Errorf("upstream received a client-supplied marker %q", forwarded[9])
	}
}
