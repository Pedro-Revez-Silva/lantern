package main

import (
	"bytes"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"

	"lantern/internal/config"
	"lantern/internal/frontdoor"
	"lantern/internal/origin"
	"lantern/internal/routes"
	"lantern/internal/store/storetest"
)

func TestAppleAppGroupSelectsExplicitly(t *testing.T) {
	cfg := backgroundTVConfig(t, routes.AppleAppGroup)
	cfg.PublicOrigin = origin.Origin{Scheme: "https", Host: "lantern.example.net"}
	native, closeRoutes, err := nativeRoutes(t.Context(), cfg, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	defer closeRoutes()
	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "http://lantern.test/api/apple-app/release", nil)
	request.Host = "lantern.example.net"
	handler, claimed := native.Claim(request)
	if !claimed {
		t.Fatal("explicit apple-app group did not claim its route")
	}
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusUnauthorized && recorder.Code != http.StatusNotFound {
		t.Fatalf("unexpected Apple response: %d %s", recorder.Code, recorder.Body)
	}
}

func TestAppleNamespaceIsLocalAndNeverReachesTheUpstream(t *testing.T) {
	for _, test := range []struct {
		name    string
		groups  []string
		prepare func(t *testing.T, cfg *config.Config)
		status  map[string]int
	}{
		{
			name:   "selected",
			groups: []string{routes.AppleAppGroup},
			status: map[string]int{"GET /api/apple-app/release": http.StatusUnauthorized},
		},
		{
			name:   "unselected",
			groups: nil,
		},
		{
			name:   "unready",
			groups: []string{routes.AppleAppGroup},
			prepare: func(t *testing.T, cfg *config.Config) {
				storetest.Exec(t, storetest.Raw(t, cfg.Database), "DROP TABLE account_sessions")
			},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			var upstreamCalls atomic.Int64
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				upstreamCalls.Add(1)
				w.WriteHeader(http.StatusNoContent)
			}))
			defer upstream.Close()
			target, err := url.Parse(upstream.URL)
			if err != nil {
				t.Fatal(err)
			}
			cfg := backgroundTVConfig(t, test.groups...)
			cfg.Upstream = target
			cfg.PublicOrigin = origin.Origin{Scheme: "https", Host: "lantern.example.net"}
			cfg.TrustedProxies = []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}
			cfg.MaxBodyBytes = 1 << 20
			if test.prepare != nil {
				test.prepare(t, &cfg)
			}
			var logs bytes.Buffer
			logger := slog.New(slog.NewTextHandler(&logs, nil))
			native, closeRoutes, err := nativeRoutes(t.Context(), cfg, logger)
			if err != nil {
				t.Fatal(err)
			}
			defer closeRoutes()
			front := frontdoor.New(frontdoor.Options{Config: cfg, Native: native, Logger: logger})
			for _, request := range []struct {
				method, path string
				status       int
			}{
				{http.MethodGet, "/api/apple-app", http.StatusNotFound},
				{http.MethodGet, "/api/apple-app/unknown/extra", http.StatusNotFound},
				{http.MethodPost, "/api/apple-app/release", http.StatusNotFound},
				{http.MethodGet, "/api/apple-app/manifest/S3CR3TSENTINEL0123456789abcdefghijklmnopq.plist", http.StatusNotFound},
				{http.MethodGet, "//api/apple-app/manifest/S3CR3TSENTINEL0123456789abcdefghijklmnopq.plist", http.StatusNotFound},
				{http.MethodGet, "/api//apple-app/manifest/S3CR3TSENTINEL0123456789abcdefghijklmnopq.plist", http.StatusNotFound},
				{http.MethodGet, "/api/x/../apple-app/altstore/S3CR3TSENTINEL0123456789abcdefghijklmnopq.json", http.StatusNotFound},
				{http.MethodOptions, "/api/apple-app/release", http.StatusNotFound},
				{http.MethodGet, "/api/apple-app/release", test.status["GET /api/apple-app/release"]},
			} {
				if request.status == 0 {
					request.status = http.StatusNotFound
				}
				httpRequest := httptest.NewRequest(request.method, "http://lantern.example.net"+request.path, nil)
				httpRequest.Host = "lantern.example.net"
				httpRequest.RemoteAddr = "127.0.0.1:49152"
				httpRequest.Header.Set("X-Forwarded-Proto", "https")
				recorder := httptest.NewRecorder()
				front.ServeHTTP(recorder, httpRequest)
				if recorder.Code != request.status {
					t.Fatalf("%s %s: %d %s", request.method, request.path, recorder.Code, recorder.Body)
				}
				if recorder.Header().Get("Cache-Control") != "no-store" ||
					(recorder.Code == http.StatusNotFound && recorder.Header().Get("Referrer-Policy") != "no-referrer") ||
					recorder.Header().Get("Location") != "" {
					t.Fatalf("%s %s headers: %v", request.method, request.path, recorder.Header())
				}
				if request.method == http.MethodHead && recorder.Body.Len() != 0 {
					t.Fatalf("%s %s HEAD returned a body", request.method, request.path)
				}
				if strings.Contains(recorder.Body.String(), "S3CR3TSENTINEL") {
					t.Fatalf("%s %s leaked a marker: %s", request.method, request.path, recorder.Body)
				}
			}
			head := httptest.NewRequest(http.MethodHead, "http://lantern.example.net/api/apple-app/manifest/S3CR3TSENTINEL0123456789abcdefghijklmnopq.plist", nil)
			head.Host = "lantern.example.net"
			head.RemoteAddr = "127.0.0.1:49152"
			head.Header.Set("X-Forwarded-Proto", "https")
			headRecorder := httptest.NewRecorder()
			front.ServeHTTP(headRecorder, head)
			if headRecorder.Code != http.StatusNotFound || headRecorder.Body.Len() != 0 ||
				headRecorder.Header().Get("Cache-Control") != "no-store" || headRecorder.Header().Get("Referrer-Policy") != "no-referrer" {
				t.Fatalf("HEAD Apple namespace: %d %v %q", headRecorder.Code, headRecorder.Header(), headRecorder.Body)
			}
			if upstreamCalls.Load() != 0 {
				t.Fatalf("the upstream received %d Apple namespace requests", upstreamCalls.Load())
			}
			if strings.Contains(logs.String(), "S3CR3TSENTINEL") {
				t.Fatalf("logs leaked a capability marker: %s", logs.String())
			}
		})
	}
}

func TestAppleOverTheAirInstallsFollowSelectionOwnership(t *testing.T) {
	const notice = "Apple over-the-air installs are off while Node can change profile selections"
	for name, proxied := range map[string]bool{"Node upstream": true, "no upstream": false} {
		t.Run(name, func(t *testing.T) {
			cfg := backgroundTVConfig(t, routes.AppleAppGroup)
			cfg.PublicOrigin = origin.Origin{Scheme: "https", Host: "lantern.example.net"}
			if proxied {
				cfg.Upstream = &url.URL{Scheme: "http", Host: "127.0.0.1:9"}
			}
			var logs bytes.Buffer
			_, closeRoutes, err := nativeRoutes(t.Context(), cfg, slog.New(slog.NewTextHandler(&logs, nil)))
			if err != nil {
				t.Fatal(err)
			}
			defer closeRoutes()
			if strings.Contains(logs.String(), notice) != proxied {
				t.Fatalf("over-the-air notice with a Node upstream=%v: %s", proxied, logs.String())
			}
		})
	}
}

func TestAnUnreadableAppleReleaseIsReportedAtStartup(t *testing.T) {
	cfg := backgroundTVConfig(t, routes.AppleAppGroup)
	cfg.PublicOrigin = origin.Origin{Scheme: "https", Host: "lantern.example.net"}
	cfg.AppleReleaseDir = t.TempDir()
	var logs bytes.Buffer
	_, closeRoutes, err := nativeRoutes(t.Context(), cfg, slog.New(slog.NewTextHandler(&logs, nil)))
	if err != nil {
		t.Fatal(err)
	}
	defer closeRoutes()
	if !strings.Contains(logs.String(), "Apple package unavailable") {
		t.Fatalf("an empty release directory was not reported: %s", logs.String())
	}
}
