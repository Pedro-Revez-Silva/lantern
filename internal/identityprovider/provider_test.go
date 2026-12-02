package identityprovider

import (
	"compress/gzip"
	"compress/zlib"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func fixtureSettings(server, method, secret string) Settings {
	values := map[string]string{
		"LANTERN_OIDC": "on", "LANTERN_OIDC_ISSUER": server,
		"LANTERN_OIDC_CLIENT_ID": "fixture.test_app-", "LANTERN_OIDC_CLIENT_SECRET": secret,
		"LANTERN_OIDC_CLIENT_AUTH": method, "LANTERN_OIDC_REDIRECT_URI": server + CallbackPath,
	}
	return Load(func(key string) (string, bool) {
		value, ok := values[key]
		return value, ok
	})
}

func TestOutboundProviderRequestsAreBoundedAndNeverFollowRedirects(t *testing.T) {
	var called atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(strings.ToLower(r.Header.Get("Accept-Encoding")), "br") {
			t.Error("identity provider request advertised Brotli")
		}
		switch r.URL.Path {
		case "/brotli":
			w.Header().Set("Content-Encoding", "br")
			io.WriteString(w, "{}")
		case "/short":
			w.Header().Set("Content-Length", "64")
			io.WriteString(w, "{}")
		case "/redirect":
			http.Redirect(w, r, "/destination", http.StatusFound)
		case "/destination":
			called.Store(true)
		case "/gzip":
			w.Header().Set("Content-Encoding", "gzip")
			compressed := gzip.NewWriter(w)
			_, _ = compressed.Write([]byte(strings.Repeat(" ", maxResponseBytes+1)))
			_ = compressed.Close()
		case "/chunked":
			w.WriteHeader(http.StatusOK)
			w.(http.Flusher).Flush()
			_, _ = w.Write([]byte(strings.Repeat(" ", maxResponseBytes+1)))
		case "/declared":
			w.Header().Set("Content-Length", "262145")
			w.WriteHeader(200)
		case "/limit":
			_, _ = w.Write([]byte(strings.Repeat(" ", maxResponseBytes)))
		}
	}))
	defer server.Close()
	options := fixtureSettings(server.URL, "none", "")
	p := NewProvider(options.Config, nil)
	defer p.Close()
	for _, c := range []struct {
		path string
		want error
	}{
		{"/redirect", Failure(Invalid)},
		{"/brotli", Failure(Unavailable)},
		{"/short", Failure(Unavailable)},
		{"/gzip", Failure(Unavailable)},
		{"/chunked", Failure(Unavailable)},
		{"/declared", Failure(Unavailable)},
		{"/limit", nil},
	} {
		t.Run(c.path, func(t *testing.T) {
			target, err := url.Parse(server.URL + c.path)
			if err != nil {
				t.Fatal(err)
			}
			raw, err := p.fetch(t.Context(), target, "", false, false)
			if !errors.Is(err, c.want) || (c.want == nil && len(raw) != maxResponseBytes) {
				t.Fatalf("received %d bytes and error %v, expected %v", len(raw), err, c.want)
			}
		})
	}
	if called.Load() {
		t.Fatal("provider redirect was followed")
	}
}

func TestProviderDecodesRepeatedContentEncodingFields(t *testing.T) {
	const document = `{"issuer":"loopback-fixture"}`
	for _, c := range []struct {
		headers    []string
		gzipLayers int
	}{
		{[]string{"gzip, deflate"}, 1},
		{[]string{"gzip", "deflate"}, 1},
		{[]string{"GZIP, gzip", "deflate"}, 2},
	} {
		t.Run(strings.Join(c.headers, "/"), func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				for _, encoding := range c.headers {
					w.Header().Add("Content-Encoding", encoding)
				}
				deflated := zlib.NewWriter(w)
				defer deflated.Close()
				var destination io.Writer = deflated
				for range c.gzipLayers {
					gzipped := gzip.NewWriter(destination)
					defer gzipped.Close()
					destination = gzipped
				}
				_, _ = destination.Write([]byte(document))
			}))
			defer server.Close()
			provider := NewProvider(fixtureSettings(server.URL, "none", "").Config, nil)
			defer provider.Close()
			endpoint, err := url.Parse(server.URL)
			if err != nil {
				t.Fatal(err)
			}
			body, err := provider.fetch(t.Context(), endpoint, "", false, false)
			if err != nil || string(body) != document {
				t.Fatalf("provider fetch decoded %d bytes with error %v, want the discovery document", len(body), err)
			}
		})
	}
}

func TestProviderClientAuthenticationUsesOneConfiguredMethod(t *testing.T) {
	for _, method := range []string{"client_secret_basic", "client_secret_post", "none"} {
		t.Run(method, func(t *testing.T) {
			credential := ""
			if method != "none" {
				credential = NewAttempt(false, false).Nonce + "%!"
			}
			attempt := NewAttempt(false, false)
			var accepted atomic.Bool
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				base := "http://" + r.Host
				switch r.URL.Path {
				case "/.well-known/openid-configuration":
					_ = json.NewEncoder(w).Encode(map[string]string{
						"issuer": base, "authorization_endpoint": base + "/authorize",
						"token_endpoint": base + "/token", "jwks_uri": base + "/keys",
					})
				case "/token":
					if err := r.ParseForm(); err != nil {
						w.WriteHeader(400)
						return
					}
					user, password, basic := r.BasicAuth()
					client, _ := url.QueryUnescape(user)
					value, _ := url.QueryUnescape(password)
					valid := r.Form.Get("code_verifier") == attempt.Verifier &&
						r.Form.Get("redirect_uri") == base+CallbackPath &&
						r.Form.Get("grant_type") == "authorization_code" && r.Form.Get("code") == "test"
					switch method {
					case "client_secret_basic":
						valid = valid && basic && client == "fixture.test_app-" && value == credential &&
							!r.Form.Has("client_id") && !r.Form.Has("client_secret")
					case "client_secret_post":
						valid = valid && !basic && r.Form.Get("client_id") == "fixture.test_app-" && r.Form.Get("client_secret") == credential
					default:
						valid = valid && !basic && r.Form.Get("client_id") == "fixture.test_app-" && !r.Form.Has("client_secret")
					}
					accepted.Store(valid)
					w.WriteHeader(400)
				}
			}))
			defer server.Close()
			settings := fixtureSettings(server.URL, method, " "+credential+" ")
			if settings.Config == nil {
				t.Fatal("the fixture settings were rejected")
			}
			p := NewProvider(settings.Config, nil)
			defer p.Close()
			_, err := p.Complete(t.Context(), attempt, [][2]string{{"state", attempt.State}, {"code", "test"}}, time.Now)
			if !errors.Is(err, Failure(Invalid)) || !accepted.Load() {
				t.Fatal("incorrect token request or response classification")
			}
		})
	}
}

func TestProviderTransportUsesTheCanonicalLoopbackAddress(t *testing.T) {
	for _, c := range []struct {
		target            string
		loopback, allowed bool
	}{
		{"http://127.1/callback", true, true},
		{"HTTP://0x7f000001/callback", true, true},
		{"http://[0:0:0:0:0:0:0:1]/callback", true, true},
		{"http://127.0.0.2/callback", true, false},
		{"http://localhost./callback", true, false},
		{"http://localhost/callback", false, false},
		{"http://[::ffff:127.0.0.1]/callback", true, false},
		{"https://example.invalid/key", false, true},
		{"https://operator@example.invalid/key", false, false},
		{"https://example.invalid/key#fragment", false, false},
	} {
		_, actual := providerEndpoint(c.target, c.loopback)
		if actual != c.allowed {
			t.Errorf("provider endpoint %q with loopback=%v was allowed=%v", c.target, c.loopback, actual)
		}
	}
}
