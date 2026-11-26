package frontdoor

import (
	"net/http"
	"net/http/httptest"
	"net/netip"
	"reflect"
	"strings"
	"testing"

	"lantern/internal/config"
	"lantern/internal/origin"
)

const (
	trustedPeer   = "127.0.0.1:50000"
	untrustedPeer = "203.0.113.7:50000"
	publicHost    = "lantern.example.org"
	publicOrigin  = "https://lantern.example.org"
)

type proxiedCall struct {
	method string
	path   string
	peer   string
	host   string
	header map[string][]string
}

func throughFrontDoor(t *testing.T, upstream http.Handler, adjust func(*config.Config), call proxiedCall) *httptest.ResponseRecorder {
	t.Helper()
	back := httptest.NewServer(upstream)
	t.Cleanup(back.Close)
	cfg := testConfig(t, back.URL)
	if adjust != nil {
		adjust(&cfg)
	}
	handler := New(Options{Config: cfg, Logger: quietLogger()})
	method := call.method
	if method == "" {
		method = http.MethodPost
	}
	path := call.path
	if path == "" {
		path = "/api/profiles/clear"
	}
	request := httptest.NewRequest(method, path, strings.NewReader("{}"))
	request.RemoteAddr = call.peer
	request.Host = call.host
	for name, values := range call.header {
		request.Header[http.CanonicalHeaderKey(name)] = values
	}
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	return recorder
}

func publicCall(method, path string, header map[string][]string) proxiedCall {
	merged := map[string][]string{"X-Forwarded-Proto": {"https"}, "X-Lantern-Request": {"1"}}
	for name, values := range header {
		merged[name] = values
	}
	return proxiedCall{method: method, path: path, peer: trustedPeer, host: publicHost, header: merged}
}

const forwarded = -1

func TestOriginPolicyMatrix(t *testing.T) {
	cases := []struct {
		name       string
		adjust     func(*config.Config)
		call       proxiedCall
		wantStatus int
		wantOrigin []string
	}{
		{"verified public origin is removed on a write", publicHTTPS, publicCall("POST", "", map[string][]string{"Origin": {publicOrigin}}), forwarded, nil},
		{"verified public origin is removed with an explicit default port in Host", publicHTTPS, proxiedCall{peer: trustedPeer, host: "Lantern.Example.org:443", header: map[string][]string{"Origin": {publicOrigin}, "X-Forwarded-Proto": {"https"}}}, forwarded, nil},
		{"verified public origin is removed on a read (Quick Connect lookup)", publicHTTPS, publicCall("GET", "/QuickConnect/Authorize?code=123456", map[string][]string{"Origin": {publicOrigin}}), forwarded, nil},
		{"verified public origin is removed on OPTIONS", publicHTTPS, publicCall("OPTIONS", "/api/tv-pairing", map[string][]string{"Origin": {publicOrigin}}), forwarded, nil},
		{"Node's own http origin is refused on a write", publicHTTPS, publicCall("POST", "", map[string][]string{"Origin": {"http://lantern.example.org"}}), 403, nil},
		{"Node's own http origin is refused even with a TV credential", publicHTTPS, publicCall("POST", "", map[string][]string{"Origin": {"http://lantern.example.org"}, "Authorization": {"LanternDevice " + strings.Repeat("a", 64)}}), 403, nil},
		{"Node's own http origin is refused on a read", publicHTTPS, publicCall("GET", "/QuickConnect/Authorize?code=1", map[string][]string{"Origin": {"http://lantern.example.org"}}), 403, nil},
		{"Node's own http origin is refused on a Jellyfin write", publicHTTPS, publicCall("POST", "/QuickConnect/Authorize?code=1", map[string][]string{"Origin": {"http://lantern.example.org"}}), 403, nil},
		{"hostile origin on an API write is answered by the front door", publicHTTPS, publicCall("POST", "", map[string][]string{"Origin": {"https://evil.example"}}), 403, nil},
		{"lookalike origin on an API write is refused", publicHTTPS, publicCall("POST", "", map[string][]string{"Origin": {"https://lantern.example.org.evil.example"}}), 403, nil},
		{"opaque origin on an API write is refused", publicHTTPS, publicCall("POST", "", map[string][]string{"Origin": {"null"}}), 403, nil},
		{"hostile origin under a dot-segment spelling of /api is refused", publicHTTPS, publicCall("POST", "/media/../api/./profiles/clear", map[string][]string{"Origin": {"https://evil.example"}}), 403, nil},
		{"hostile origin under a percent-encoded dot segment is refused", publicHTTPS, publicCall("POST", "/x/%2e%2E/api/profiles/clear", map[string][]string{"Origin": {"https://evil.example"}}), 403, nil},
		{"hostile origin without X-Lantern-Request goes to Node for its own refusal", publicHTTPS, proxiedCall{peer: trustedPeer, host: publicHost, header: map[string][]string{"Origin": {"https://evil.example"}, "X-Forwarded-Proto": {"https"}}}, forwarded, []string{"https://evil.example"}},
		{"hostile origin with a TV credential goes to Node unchanged", publicHTTPS, publicCall("POST", "", map[string][]string{"Origin": {"https://evil.example"}, "Authorization": {"LanternDevice nope"}}), forwarded, []string{"https://evil.example"}},
		{"hostile origin with a pairing credential goes to Node unchanged", publicHTTPS, publicCall("POST", "", map[string][]string{"Origin": {"null"}, "Authorization": {"LanternPair " + strings.Repeat("b", 64)}}), forwarded, []string{"null"}},
		{"hostile origin on the TV pairing start goes to Node unchanged", publicHTTPS, publicCall("POST", "/api/tv-pairing/", map[string][]string{"Origin": {"null"}}), forwarded, []string{"null"}},
		{"hostile origin on a Jellyfin write goes to Node unchanged", publicHTTPS, publicCall("POST", "/Users/AuthenticateByName", map[string][]string{"Origin": {"https://jellyfin-web.example"}}), forwarded, []string{"https://jellyfin-web.example"}},
		{"hostile origin on a read goes to Node unchanged", publicHTTPS, publicCall("GET", "/QuickConnect/Authorize?code=1", map[string][]string{"Origin": {"https://evil.example"}}), forwarded, []string{"https://evil.example"}},
		{"two origin headers are refused", publicHTTPS, publicCall("POST", "", map[string][]string{"Origin": {publicOrigin, publicOrigin}}), 400, nil},
		{"no origin stays absent", publicHTTPS, publicCall("POST", "", nil), forwarded, nil},
		{"public origin from an untrusted peer is not verified", publicHTTPS, proxiedCall{peer: untrustedPeer, host: publicHost, header: map[string][]string{"Origin": {publicOrigin}, "X-Lantern-Request": {"1"}}}, forwarded, []string{publicOrigin}},
		{"spoofed X-Forwarded-Proto from an untrusted peer is ignored", publicHTTPS, proxiedCall{peer: untrustedPeer, host: publicHost, header: map[string][]string{"Origin": {publicOrigin}, "X-Forwarded-Proto": {"https"}}}, forwarded, []string{publicOrigin}},
		{"internal http origin from an untrusted peer stays Node's decision", publicHTTPS, proxiedCall{peer: untrustedPeer, host: publicHost, header: map[string][]string{"Origin": {"http://lantern.example.org"}}}, forwarded, []string{"http://lantern.example.org"}},
		{"a trusted peer that did not terminate TLS is not verified", publicHTTPS, proxiedCall{peer: trustedPeer, host: publicHost, header: map[string][]string{"Origin": {publicOrigin}, "X-Forwarded-Proto": {"http"}}}, forwarded, []string{publicOrigin}},
		{"a comma list in X-Forwarded-Proto is not https", publicHTTPS, proxiedCall{peer: trustedPeer, host: publicHost, header: map[string][]string{"Origin": {publicOrigin}, "X-Forwarded-Proto": {"https, http"}}}, forwarded, []string{publicOrigin}},
		{"two X-Forwarded-Proto headers are not https", publicHTTPS, proxiedCall{peer: trustedPeer, host: publicHost, header: map[string][]string{"Origin": {publicOrigin}, "X-Forwarded-Proto": {"https", "https"}}}, forwarded, []string{publicOrigin}},
		{"a trusted peer on another host is not verified", publicHTTPS, proxiedCall{peer: trustedPeer, host: "other.example.org", header: map[string][]string{"Origin": {"https://other.example.org"}, "X-Forwarded-Proto": {"https"}}}, forwarded, []string{"https://other.example.org"}},
		{"direct tailnet access is untouched", publicHTTPS, proxiedCall{peer: untrustedPeer, host: "lantern:4317", header: map[string][]string{"Origin": {"http://lantern:4317"}}}, forwarded, []string{"http://lantern:4317"}},
		{"tailnet hostile origin is still Node's decision", publicHTTPS, proxiedCall{peer: untrustedPeer, host: "lantern:4317", header: map[string][]string{"Origin": {"https://evil.example"}, "X-Lantern-Request": {"1"}}}, forwarded, []string{"https://evil.example"}},
		{"tailnet duplicate origins are still Node's decision", publicHTTPS, proxiedCall{peer: untrustedPeer, host: "lantern:4317", header: map[string][]string{"Origin": {"http://lantern:4317", "https://evil.example"}}}, forwarded, []string{"http://lantern:4317", "https://evil.example"}},
		{"without a public URL nothing is verified", func(c *config.Config) { c.TrustedProxies = []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")} }, publicCall("POST", "", map[string][]string{"Origin": {publicOrigin}}), forwarded, []string{publicOrigin}},
		{"a plain http public URL leaves Node in charge", func(c *config.Config) { c.PublicOrigin = origin.Origin{Scheme: "http", Host: "lantern.lan"} }, proxiedCall{peer: untrustedPeer, host: "lantern.lan", header: map[string][]string{"Origin": {"http://lantern.lan"}}}, forwarded, []string{"http://lantern.lan"}},
		{"IPv6 public origin compares in canonical form", func(c *config.Config) {
			c.PublicOrigin = origin.Origin{Scheme: "https", Host: "[2001:db8::1]"}
			c.TrustedProxies = []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}
		}, proxiedCall{peer: trustedPeer, host: "[2001:DB8:0::1]:443", header: map[string][]string{"Origin": {"https://[2001:db8::1]"}, "X-Forwarded-Proto": {"https"}}}, forwarded, nil},
		{"an IPv4-mapped peer matches an IPv4 trusted range", publicHTTPS, proxiedCall{peer: "[::ffff:127.0.0.1]:5000", host: publicHost, header: map[string][]string{"Origin": {publicOrigin}, "X-Forwarded-Proto": {"https"}}}, forwarded, nil},
		{"an IPv6 peer outside an IPv6 trusted range is untrusted", func(c *config.Config) {
			publicHTTPS(c)
			c.TrustedProxies = []netip.Prefix{netip.MustParsePrefix("2001:db8::/64")}
		}, proxiedCall{peer: "[2001:db8:0:1::7]:5000", host: publicHost, header: map[string][]string{"Origin": {publicOrigin}, "X-Forwarded-Proto": {"https"}}}, forwarded, []string{publicOrigin}},
		{"an IPv6 peer inside an IPv6 trusted range is trusted", func(c *config.Config) {
			publicHTTPS(c)
			c.TrustedProxies = []netip.Prefix{netip.MustParsePrefix("2001:db8::/64")}
		}, proxiedCall{peer: "[2001:db8::7%eth0]:5000", host: publicHost, header: map[string][]string{"Origin": {publicOrigin}, "X-Forwarded-Proto": {"https"}}}, forwarded, nil},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			upstream := &recordingUpstream{}
			recorder := throughFrontDoor(t, upstream, c.adjust, c.call)
			if c.wantStatus != forwarded {
				if recorder.Code != c.wantStatus || upstream.count() != 0 {
					t.Fatalf("status %d with %d upstream requests, want %d answered by the front door (%s)", recorder.Code, upstream.count(), c.wantStatus, recorder.Body)
				}
				return
			}
			if recorder.Code != http.StatusOK {
				t.Fatalf("status %d (%s), want the request forwarded", recorder.Code, recorder.Body)
			}
			if got := upstream.last(t).header.Values("Origin"); !reflect.DeepEqual(got, c.wantOrigin) {
				t.Fatalf("upstream Origin %q, want %q", got, c.wantOrigin)
			}
		})
	}
}

func TestFrontDoorRefusalsUseNodesBody(t *testing.T) {
	recorder := throughFrontDoor(t, &recordingUpstream{}, publicHTTPS, publicCall("POST", "", map[string][]string{"Origin": {"https://evil.example"}}))
	want := http.Header{"Cache-Control": {"no-store"}, "Content-Type": {"application/json"}, "X-Content-Type-Options": {"nosniff"}, "Content-Length": {"50"}, "Connection": {"close"}}
	if recorder.Code != 403 || recorder.Body.String() != `{"error":"Cross-origin requests are not allowed."}` || !reflect.DeepEqual(recorder.Header(), want) {
		t.Fatalf("%d %v %s", recorder.Code, recorder.Header(), recorder.Body)
	}
}

func TestConnectionCannotNominateHeadersLanternChecks(t *testing.T) {
	for _, nominated := range []string{"Origin", "cookie", "Authorization", "Host", "X-Lantern-Request", "x-lantern-profile", "Content-Length", "X-Forwarded-Proto", "X-Forwarded-For", "Forwarded", "X-Emby-Token", "keep-alive, Origin"} {
		for _, call := range []proxiedCall{
			publicCall("POST", "", map[string][]string{"Origin": {"https://evil.example"}, "Connection": {nominated}}),
			{peer: untrustedPeer, host: "lantern:4317", header: map[string][]string{"Origin": {"https://evil.example"}, "Connection": {nominated}}},
		} {
			upstream := &recordingUpstream{}
			recorder := throughFrontDoor(t, upstream, publicHTTPS, call)
			if recorder.Code != 400 || upstream.count() != 0 || !strings.Contains(recorder.Body.String(), "The Connection header lists") {
				t.Fatalf("Connection: %s for %s: %d %s with %d upstream requests", nominated, call.host, recorder.Code, recorder.Body, upstream.count())
			}
		}
	}
	upstream := &recordingUpstream{}
	recorder := throughFrontDoor(t, upstream, publicHTTPS, publicCall("POST", "", map[string][]string{"Origin": {publicOrigin}, "Connection": {"keep-alive, X-Custom"}, "X-Custom": {"1"}}))
	if recorder.Code != 200 || upstream.last(t).header.Get("X-Custom") != "" {
		t.Fatalf("ordinary hop-by-hop use: %d, X-Custom %q", recorder.Code, upstream.last(t).header.Get("X-Custom"))
	}
}

func TestSecureIsAddedToCookiesOnlyForTheHTTPSPublicOrigin(t *testing.T) {
	session := "lantern_device=" + strings.Repeat("a", 64) + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000"
	alreadySecure := "lantern_oidc=1; Path=/api/auth/oidc; HttpOnly; secure; SameSite=Lax"
	secureInValue := "note=Secure; Path=/"
	upstream := func() *recordingUpstream {
		return &recordingUpstream{respond: func(w http.ResponseWriter, r *http.Request) {
			w.Header().Add("Set-Cookie", session)
			w.Header().Add("Set-Cookie", alreadySecure)
			w.Header().Add("Set-Cookie", secureInValue)
			w.WriteHeader(http.StatusOK)
		}}
	}
	public := proxiedCall{peer: trustedPeer, host: publicHost, header: map[string][]string{"Origin": {publicOrigin}, "X-Forwarded-Proto": {"https"}}}
	got := throughFrontDoor(t, upstream(), publicHTTPS, public).Result().Header.Values("Set-Cookie")
	want := []string{session + "; Secure", alreadySecure, secureInValue + "; Secure"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("Set-Cookie %q, want %q", got, want)
	}
	for _, plain := range []proxiedCall{
		{peer: untrustedPeer, host: "lantern:4317", header: map[string][]string{"Origin": {"http://lantern:4317"}}},
		{peer: untrustedPeer, host: publicHost, header: map[string][]string{"X-Forwarded-Proto": {"https"}}},
	} {
		got := throughFrontDoor(t, upstream(), publicHTTPS, plain).Result().Header.Values("Set-Cookie")
		if !reflect.DeepEqual(got, []string{session, alreadySecure, secureInValue}) {
			t.Fatalf("plain HTTP request changed cookies: %q", got)
		}
	}
}

var spoofedForwarding = map[string][]string{
	"X-Forwarded-For":     {"198.51.100.1"},
	"X-Forwarded-Host":    {"evil.example"},
	"X-Forwarded-Proto":   {"https"},
	"X-Forwarded-Port":    {"443"},
	"Forwarded":           {"for=198.51.100.1;proto=https"},
	"X-Real-Ip":           {"198.51.100.1"},
	"Cf-Connecting-Ip":    {"198.51.100.1"},
	"True-Client-Ip":      {"198.51.100.1"},
	"X-Client-Ip":         {"198.51.100.1"},
	"X-Cluster-Client-Ip": {"198.51.100.1"},
	"Fastly-Client-Ip":    {"198.51.100.1"},
	"X-Original-Url":      {"/api/admin"},
	"Idempotency-Key":     {"k1"},
	"X-Idempotency-Key":   {"k2"},
}

func TestForwardedHeadersFromUntrustedPeersAreReplaced(t *testing.T) {
	upstream := &recordingUpstream{}
	throughFrontDoor(t, upstream, publicHTTPS, proxiedCall{peer: untrustedPeer, host: publicHost, header: spoofedForwarding})
	seen := upstream.last(t).header
	for name := range spoofedForwarding {
		switch name {
		case "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto":
			continue
		}
		if got := seen.Values(name); got != nil {
			t.Fatalf("%s = %q reached Node from an untrusted peer", name, got)
		}
	}
	want := map[string][]string{"X-Forwarded-For": {"203.0.113.7"}, "X-Forwarded-Host": {publicHost}, "X-Forwarded-Proto": {"http"}}
	for name, values := range want {
		if got := seen.Values(name); !reflect.DeepEqual(got, values) {
			t.Fatalf("%s = %q, want %q", name, got, values)
		}
	}
}

func TestForwardedHeadersFromTrustedPeersAreKeptAndExtended(t *testing.T) {
	upstream := &recordingUpstream{}
	throughFrontDoor(t, upstream, publicHTTPS, proxiedCall{peer: trustedPeer, host: publicHost, header: spoofedForwarding})
	seen := upstream.last(t).header
	for name, values := range spoofedForwarding {
		var want []string
		switch name {
		case "X-Forwarded-For":
			want = []string{"198.51.100.1, 127.0.0.1"}
		case "X-Forwarded-Host", "X-Forwarded-Proto":
			want = values
		}
		if got := seen.Values(name); !reflect.DeepEqual(got, want) {
			t.Fatalf("%s = %q, want %q", name, got, want)
		}
	}
}

func TestNativeHandlersSeeTheCleanedRequest(t *testing.T) {
	var seen http.Header
	native := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = r.Header.Clone()
		w.WriteHeader(http.StatusNoContent)
	})
	cfg := testConfig(t, "http://127.0.0.1:9")
	publicHTTPS(&cfg)
	handler := New(Options{Config: cfg, Logger: quietLogger(), Native: claimByPath{"POST /api/ported": native}})
	request := httptest.NewRequest(http.MethodPost, "/api/ported", strings.NewReader("{}"))
	request.RemoteAddr = untrustedPeer
	request.Host = publicHost
	for name, values := range spoofedForwarding {
		request.Header[name] = values
	}
	handler.ServeHTTP(httptest.NewRecorder(), request)
	if seen == nil {
		t.Fatal("the native handler did not run")
	}
	for _, name := range []string{"X-Real-Ip", "Cf-Connecting-Ip", "Forwarded", "X-Forwarded-Port", "Idempotency-Key", "X-Original-Url"} {
		if seen.Get(name) != "" {
			t.Fatalf("native handler saw %s", name)
		}
	}
	if seen.Get("X-Forwarded-For") != "203.0.113.7" || seen.Get("X-Forwarded-Proto") != "http" {
		t.Fatalf("native handler saw X-Forwarded-For %q, X-Forwarded-Proto %q", seen.Get("X-Forwarded-For"), seen.Get("X-Forwarded-Proto"))
	}
	verified := httptest.NewRequest(http.MethodPost, "/api/ported", strings.NewReader("{}"))
	verified.RemoteAddr = trustedPeer
	verified.Host = publicHost
	verified.Header.Set("X-Forwarded-Proto", "https")
	verified.Header.Set("Origin", publicOrigin)
	cfg.TrustedProxies = []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}
	New(Options{Config: cfg, Logger: quietLogger(), Native: claimByPath{"POST /api/ported": native}}).ServeHTTP(httptest.NewRecorder(), verified)
	if seen.Get("Origin") != "" {
		t.Fatalf("native handler saw verified Origin %q", seen.Get("Origin"))
	}
}
