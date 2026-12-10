package frontdoor

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"lantern/internal/config"
)

const (
	testProxySecret  = "0123456789abcdef0123456789abcdef"
	wireCountHeader  = "X-Lantern-Counted-Rate-Limit"
	wireSecretHeader = "X-Lantern-Internal-Proxy-Secret"
)

var wireInternalHeaders = []string{wireCountHeader, wireSecretHeader}

type countingNative struct {
	t      *testing.T
	family string
}

func (n countingNative) Claim(r *http.Request) (http.Handler, bool) {
	for _, header := range wireInternalHeaders {
		if got := r.Header.Values(header); got != nil {
			n.t.Errorf("native routing saw client-supplied %s = %q", header, got)
		}
	}
	MarkRateLimitCounted(r, n.family)
	return nil, false
}

func TestInternalHeadersComeOnlyFromTheFrontDoor(t *testing.T) {
	for _, c := range []struct {
		name, secret, family           string
		wantSecretSent, wantFamilySent string
	}{
		{"counted with a secret", testProxySecret, "login", testProxySecret, "login"},
		{"counted without a secret", "", "login", "", ""},
		{"uncounted with a secret", testProxySecret, "", "", ""},
		{"uncounted without a secret", "", "", "", ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			upstream := &recordingUpstream{}
			back := httptest.NewServer(upstream)
			t.Cleanup(back.Close)
			cfg := testConfig(t, back.URL)
			cfg.InternalProxySecret = c.secret
			handler := New(Options{Config: cfg, Logger: quietLogger(), Native: countingNative{t, c.family}})
			request := httptest.NewRequest(http.MethodPost, "/api/auth/login", strings.NewReader("{}"))
			request.Header.Set("Connection", strings.Join(wireInternalHeaders, ", "))
			request.Header.Set("x-lantern-counted-rate-limit", "registration")
			request.Header.Add("x-lantern-counted-rate-limit", "login")
			request.Header.Set("x-lantern-internal-proxy-secret", "client")
			request.Trailer = http.Header{wireCountHeader: {"login"}, wireSecretHeader: {"client"}}
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			if response.Code != http.StatusOK {
				t.Fatalf("front door answered %d", response.Code)
			}
			seen := upstream.last(t).header
			for header, want := range map[string]string{wireSecretHeader: c.wantSecretSent, wireCountHeader: c.wantFamilySent} {
				if got := strings.Join(seen.Values(header), "|"); got != want {
					t.Errorf("%s reached Node as %q, want %q", header, got, want)
				}
			}
			for _, header := range wireInternalHeaders {
				if _, found := request.Trailer[header]; found {
					t.Errorf("client trailer %s was kept", header)
				}
			}
		})
	}
}

func TestClientSuppliedInternalHeadersNeverReachNode(t *testing.T) {
	upstream := &recordingUpstream{}
	front, _ := frontFor(t, upstream, func(cfg *config.Config) { cfg.InternalProxySecret = testProxySecret })
	request := mustRequest(t, http.MethodGet, front.URL+"/api/bootstrap", nil)
	request.Header.Set(wireCountHeader, "login")
	request.Header.Set(wireSecretHeader, testProxySecret)
	send(t, request)
	for _, header := range wireInternalHeaders {
		if got := upstream.last(t).header.Values(header); got != nil {
			t.Errorf("%s = %q reached Node from a client", header, got)
		}
	}
}
