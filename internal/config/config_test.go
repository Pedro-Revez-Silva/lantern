package config

import (
	"errors"
	"net/netip"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"lantern/internal/origin"
)

func lookup(values map[string]string) func(string) string {
	return func(name string) string { return values[name] }
}

func TestDefaults(t *testing.T) {
	cfg, err := Load(lookup(nil))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Listen != "127.0.0.1:4317" || cfg.Upstream.String() != "http://127.0.0.1:4318" || !cfg.PublicOrigin.IsZero() || cfg.TrustedProxies != nil || cfg.MaxBodyBytes != 1<<20 ||
		!cfg.NativeRoutes.All || cfg.Database != ".data/lantern.sqlite" || cfg.Demo || cfg.WriteWait != 5*time.Second || cfg.WriteQueue != 64 || cfg.Hashes != 4 ||
		cfg.WriteWindow != 25*time.Millisecond || cfg.WriteBurst != DefaultWriteBurst || cfg.WriteBurstHeld != DefaultWriteBurstHeldUs*time.Microsecond ||
		cfg.SchemaOwner != SchemaOwnerNode {
		t.Fatalf("defaults: %+v", cfg)
	}
}

func loopbackResolver(host string) ([]string, error) {
	return []string{"127.0.0.1", "::1"}, nil
}

func TestFullConfiguration(t *testing.T) {
	cfg, err := LoadWith(lookup(map[string]string{
		"LANTERN_LISTEN":                     ":8080",
		"LANTERN_UPSTREAM":                   "http://127.0.0.1:4400/",
		"LANTERN_PUBLIC_URL":                 "https://Lantern.Example.org:443/",
		"LANTERN_TRUSTED_PROXIES":            "127.0.0.1/32, 172.16.0.0/12,::1/128",
		"LANTERN_MAX_BODY_BYTES":             "2097152",
		"LANTERN_INTERNAL_PROXY_SECRET":      "0123456789abcdef0123456789abcdef",
		"LANTERN_NATIVE_ROUTES":              " preferences, household ",
		"LANTERN_DB":                         "/srv/lantern/lantern.sqlite",
		"LANTERN_DEMO":                       "false",
		"LANTERN_MAX_CONNECTIONS":            "2048",
		"LANTERN_NATIVE_WRITE_WAIT_MS":       "1500",
		"LANTERN_NATIVE_WRITE_QUEUE":         "8",
		"LANTERN_NATIVE_WRITE_WINDOW_MS":     "30",
		"LANTERN_NATIVE_WRITE_BURST":         "4",
		"LANTERN_NATIVE_WRITE_BURST_HELD_US": "2500",
		"LANTERN_NATIVE_HASHES":              "2",
		"LANTERN_OIDC_REDIRECT_URI":          "https://lantern.example.org/api/auth/oidc/callback",
	}), loopbackResolver)
	if err != nil {
		t.Fatal(err)
	}
	want := Config{
		Listen:       ":8080",
		PublicOrigin: origin.Origin{Scheme: "https", Host: "lantern.example.org"},
		TrustedProxies: []netip.Prefix{
			netip.MustParsePrefix("127.0.0.1/32"),
			netip.MustParsePrefix("172.16.0.0/12"),
			netip.MustParsePrefix("::1/128"),
		},
		InternalProxySecret: "0123456789abcdef0123456789abcdef",
		MaxBodyBytes:        2 << 20,
		MaxConnections:      2048,

		MaxRequestsPerClient: 96,
		SingleSignOnOrigin:   origin.Origin{Scheme: "https", Host: "lantern.example.org"},
		WriteWait:            1500 * time.Millisecond,
		WriteQueue:           8,
		WriteWindow:          30 * time.Millisecond,
		WriteBurst:           4,
		WriteBurstHeld:       2500 * time.Microsecond,
		Hashes:               2,
		NativeRoutes:         NativeRoutes{Groups: []string{"preferences", "household"}},
		Database:             "/srv/lantern/lantern.sqlite",
		SchemaOwner:          SchemaOwnerNode,
	}
	if cfg.Upstream.String() != "http://127.0.0.1:4400" {
		t.Fatalf("upstream %s", cfg.Upstream)
	}
	cfg.Upstream = nil
	if !reflect.DeepEqual(cfg, want) {
		t.Fatalf("got %+v, want %+v", cfg, want)
	}
}

func TestGoSchemaOwnerStartsWithoutAnUpstream(t *testing.T) {
	env := map[string]string{SchemaOwnerVariable: SchemaOwnerGo, "LANTERN_DEMO": "false"}
	cfg, err := Load(lookup(env))
	if err != nil || cfg.Upstream != nil || cfg.SchemaOwner != SchemaOwnerGo {
		t.Fatalf("standalone configuration: %+v, %v", cfg, err)
	}
	env["LANTERN_UPSTREAM"] = DefaultUpstream
	if _, err := Load(lookup(env)); err == nil {
		t.Fatal("standalone mode accepted a Node upstream")
	}
	env["LANTERN_UPSTREAM"] = "none"
	env["LANTERN_DEMO"] = "true"
	if _, err := Load(lookup(env)); err == nil {
		t.Fatal("standalone mode accepted demo seeding")
	}
}

func TestInvalidValuesAreRefusedWithTheirName(t *testing.T) {
	cases := map[string]map[string]string{
		"LANTERN_LISTEN: \"4317\" must be host:port":                                              {"LANTERN_LISTEN": "4317"},
		"LANTERN_LISTEN: \"127.0.0.1:99999\": the port must be":                                   {"LANTERN_LISTEN": "127.0.0.1:99999"},
		"LANTERN_LISTEN: \"lantern.lan:4317\": the host must be":                                  {"LANTERN_LISTEN": "lantern.lan:4317"},
		"LANTERN_UPSTREAM: \"https://127.0.0.1:4318\" must be an http://":                         {"LANTERN_UPSTREAM": "https://127.0.0.1:4318"},
		"LANTERN_UPSTREAM: \"http://192.168.1.5:4318\" must name a numeric loopback address":      {"LANTERN_UPSTREAM": "http://192.168.1.5:4318"},
		"LANTERN_UPSTREAM: \"http://lantern.lan:4318\" must name a numeric loopback address":      {"LANTERN_UPSTREAM": "http://lantern.lan:4318"},
		"LANTERN_UPSTREAM: \"http://127.0.0.1:4318/api\": must not contain a path":                {"LANTERN_UPSTREAM": "http://127.0.0.1:4318/api"},
		"LANTERN_UPSTREAM: \"http://***@127.0.0.1:4318\": must not contain credentials":           {"LANTERN_UPSTREAM": "http://user:pw@127.0.0.1:4318"},
		"LANTERN_PUBLIC_URL: \"lantern.example.org\" must be an http:// or https:// origin":       {"LANTERN_PUBLIC_URL": "lantern.example.org"},
		"LANTERN_PUBLIC_URL: \"ftp://lantern.example.org\" must be":                               {"LANTERN_PUBLIC_URL": "ftp://lantern.example.org"},
		"LANTERN_PUBLIC_URL: \"https://lantern.example.org/app\": must not contain a path":        {"LANTERN_PUBLIC_URL": "https://lantern.example.org/app"},
		"LANTERN_PUBLIC_URL: \"https://lantern.example.org?x=1\": must not contain a query":       {"LANTERN_PUBLIC_URL": "https://lantern.example.org?x=1"},
		"LANTERN_PUBLIC_URL: \"https://lantern.example.org#top\": must not contain a fragment":    {"LANTERN_PUBLIC_URL": "https://lantern.example.org#top"},
		"LANTERN_PUBLIC_URL: \"https://lantern.example.org:0\": not a valid host":                 {"LANTERN_PUBLIC_URL": "https://lantern.example.org:0"},
		"LANTERN_TRUSTED_PROXIES: \"10.0.0.1\" is not a CIDR range":                               {"LANTERN_TRUSTED_PROXIES": "10.0.0.1"},
		"LANTERN_TRUSTED_PROXIES: \"\" is not a CIDR range":                                       {"LANTERN_TRUSTED_PROXIES": "10.0.0.0/8,"},
		"LANTERN_TRUSTED_PROXIES: \"10.0.0.1/8\" has bits set outside its mask; write 10.0.0.0/8": {"LANTERN_TRUSTED_PROXIES": "10.0.0.1/8"},
		"LANTERN_INTERNAL_PROXY_SECRET: must be 32 to 256 letters":                                {"LANTERN_INTERNAL_PROXY_SECRET": "too short"},
		"LANTERN_MAX_BODY_BYTES: \"1MiB\" must be a whole number of bytes":                        {"LANTERN_MAX_BODY_BYTES": "1MiB"},
		"LANTERN_MAX_BODY_BYTES: \"-5\" must be a whole number of bytes":                          {"LANTERN_MAX_BODY_BYTES": "-5"},
		"LANTERN_MAX_BODY_BYTES: \"0\" must be at least 1":                                        {"LANTERN_MAX_BODY_BYTES": "0"},
		"LANTERN_NATIVE_WRITE_WINDOW_MS: \"0\" must be from 1 to 1000":                            {"LANTERN_NATIVE_WRITE_WINDOW_MS": "0"},
		"LANTERN_NATIVE_WRITE_BURST: \"0\" must be from 1 to 1000":                                {"LANTERN_NATIVE_WRITE_BURST": "0"},
		"LANTERN_NATIVE_WRITE_BURST_HELD_US: \"5ms\" must be a whole number of microseconds":      {"LANTERN_NATIVE_WRITE_BURST_HELD_US": "5ms"},
		"LANTERN_NATIVE_ROUTES: \"Preferences\" must be all, none, or":                            {"LANTERN_NATIVE_ROUTES": "Preferences"},
		"LANTERN_NATIVE_ROUTES: \"all,household,all\" must be all, none, or":                      {"LANTERN_NATIVE_ROUTES": "all,household,all"},
		"LANTERN_NATIVE_ROUTES: \"preferences,,household\" must be all, none, or":                 {"LANTERN_NATIVE_ROUTES": "preferences,,household"},
		"LANTERN_NATIVE_ROUTES: \"household,household\" names household twice":                    {"LANTERN_NATIVE_ROUTES": "household,household"},
	}
	for want, values := range cases {
		_, err := Load(lookup(values))
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%v: error %v, want it to contain %q", values, err, want)
		}
	}
}

func TestSecurityLimitsOnConfiguration(t *testing.T) {
	cases := []struct {
		values  map[string]string
		resolve Resolver
		want    string
	}{
		{map[string]string{"LANTERN_UPSTREAM": "http://localhost:4318"}, loopbackResolver, `LANTERN_UPSTREAM: "http://localhost:4318" must name a numeric loopback address, such as 127.0.0.1 or [::1]; host names, localhost included, are refused`},
		{map[string]string{"LANTERN_UPSTREAM": "http://[fe80::1%25lo]:4318"}, loopbackResolver, "must name a numeric loopback address"},
		{map[string]string{"LANTERN_UPSTREAM": "http://[::1%25lo]:4318"}, loopbackResolver, "must name a numeric loopback address"},
		{map[string]string{"LANTERN_MAX_REQUESTS_PER_CLIENT": "0"}, loopbackResolver, `LANTERN_MAX_REQUESTS_PER_CLIENT: "0" must be from 1 to LANTERN_MAX_CONNECTIONS (512)`},
		{map[string]string{"LANTERN_MAX_REQUESTS_PER_CLIENT": "513"}, loopbackResolver, `LANTERN_MAX_REQUESTS_PER_CLIENT: "513" must be from 1 to LANTERN_MAX_CONNECTIONS (512)`},
		{map[string]string{"LANTERN_MAX_REQUESTS_PER_CLIENT": "lots"}, loopbackResolver, `LANTERN_MAX_REQUESTS_PER_CLIENT: "lots" must be a whole number of requests`},
		{map[string]string{"LANTERN_LISTEN": "127.0.0.1:4318"}, loopbackResolver, "LANTERN_UPSTREAM: http://127.0.0.1:4318 is lanternd's own address (LANTERN_LISTEN 127.0.0.1:4318)"},
		{map[string]string{"LANTERN_LISTEN": ":4318"}, loopbackResolver, "is lanternd's own address"},
		{map[string]string{"LANTERN_LISTEN": "0.0.0.0:4318"}, loopbackResolver, "is lanternd's own address"},
		{map[string]string{"LANTERN_LISTEN": "[::]:4318"}, loopbackResolver, "is lanternd's own address"},
		{map[string]string{"LANTERN_LISTEN": "localhost:4400", "LANTERN_UPSTREAM": "http://127.0.0.1:4400"}, loopbackResolver, "is lanternd's own address"},
		{map[string]string{"LANTERN_LISTEN": "127.0.0.1:80", "LANTERN_UPSTREAM": "http://[::ffff:127.0.0.1]"}, loopbackResolver, "is lanternd's own address"},
		{map[string]string{"LANTERN_PUBLIC_URL": "https://alice:hunter2@lantern.example.org"}, loopbackResolver, `LANTERN_PUBLIC_URL: "https://***@lantern.example.org": must not contain credentials`},
		{map[string]string{"LANTERN_TRUSTED_PROXIES": "0.0.0.0/0"}, loopbackResolver, `"0.0.0.0/0" trusts every address; list only the reverse proxy's own address or network. A trusted proxy must itself overwrite X-Forwarded-Proto on every request`},
		{map[string]string{"LANTERN_TRUSTED_PROXIES": "::/0"}, loopbackResolver, `"::/0" trusts every address`},
		{map[string]string{"LANTERN_TRUSTED_PROXIES": "::ffff:0.0.0.0/96"}, loopbackResolver, `"::ffff:0.0.0.0/96" trusts every address`},
		{map[string]string{"LANTERN_MAX_CONNECTIONS": "0"}, loopbackResolver, `LANTERN_MAX_CONNECTIONS: "0" must be from 1 to 100000`},
		{map[string]string{"LANTERN_MAX_CONNECTIONS": "lots"}, loopbackResolver, `LANTERN_MAX_CONNECTIONS: "lots" must be a whole number of connections`},
		{map[string]string{"LANTERN_NATIVE_WRITE_WAIT_MS": "0"}, loopbackResolver, `LANTERN_NATIVE_WRITE_WAIT_MS: "0" must be from 1 to 60000`},
		{map[string]string{"LANTERN_NATIVE_WRITE_WAIT_MS": "5s"}, loopbackResolver, `LANTERN_NATIVE_WRITE_WAIT_MS: "5s" must be a whole number of milliseconds`},
		{map[string]string{"LANTERN_NATIVE_WRITE_QUEUE": "4097"}, loopbackResolver, `LANTERN_NATIVE_WRITE_QUEUE: "4097" must be from 1 to 4096`},
		{map[string]string{"LANTERN_NATIVE_WRITE_QUEUE": "-1"}, loopbackResolver, `LANTERN_NATIVE_WRITE_QUEUE: "-1" must be a whole number of waiting writes`},
		{map[string]string{"LANTERN_NATIVE_HASHES": "65"}, loopbackResolver, `LANTERN_NATIVE_HASHES: "65" must be from 1 to 64`},
		{map[string]string{"LANTERN_NATIVE_HASHES": "many"}, loopbackResolver, `LANTERN_NATIVE_HASHES: "many" must be a whole number of concurrent password checks`},
		{map[string]string{"LANTERN_PUBLIC_URL": "https://lantern.example.org", "LANTERN_OIDC_REDIRECT_URI": "https://sso.example.org/api/auth/oidc/callback"}, loopbackResolver, "LANTERN_OIDC_REDIRECT_URI: callback origin must match LANTERN_PUBLIC_URL"},
		{map[string]string{"LANTERN_PUBLIC_URL": "https://lantern.example.org", "LANTERN_OIDC_REDIRECT_URI": "http://lantern.example.org/api/auth/oidc/callback"}, loopbackResolver, "LANTERN_OIDC_REDIRECT_URI: callback origin must match LANTERN_PUBLIC_URL"},
		{map[string]string{"LANTERN_PUBLIC_URL": "https://lantern.example.org", "LANTERN_OIDC_REDIRECT_URI": "/api/auth/oidc/callback"}, loopbackResolver, "LANTERN_OIDC_REDIRECT_URI: must be an absolute http(s) URL"},
	}
	for _, c := range cases {
		_, err := LoadWith(lookup(c.values), c.resolve)
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%v: error %v, want it to contain %q", c.values, err, c.want)
		}
		if err != nil && (strings.Contains(err.Error(), "hunter2") || strings.Contains(err.Error(), "alice")) {
			t.Errorf("%v: credentials echoed in %q", c.values, err)
		}
	}
}

func TestAcceptedTrustAndSingleSignOnShapes(t *testing.T) {
	cfg, err := LoadWith(lookup(map[string]string{
		"LANTERN_TRUSTED_PROXIES":   "::ffff:10.0.0.0/104,2001:db8::/64",
		"LANTERN_PUBLIC_URL":        "https://lantern.example.org",
		"LANTERN_OIDC_REDIRECT_URI": "https://LANTERN.example.org:443/api/auth/oidc/callback",
		"LANTERN_LISTEN":            "127.0.0.1:4317",
		"LANTERN_UPSTREAM":          "http://127.0.0.2:4317",
	}), loopbackResolver)
	if err != nil {
		t.Fatal(err)
	}
	want := []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8"), netip.MustParsePrefix("2001:db8::/64")}
	if !reflect.DeepEqual(cfg.TrustedProxies, want) {
		t.Fatalf("trusted %v, want %v", cfg.TrustedProxies, want)
	}
	if cfg.SingleSignOnOrigin != cfg.PublicOrigin {
		t.Fatalf("verified single sign-on origin %v", cfg.SingleSignOnOrigin)
	}
	plain, err := LoadWith(lookup(map[string]string{"LANTERN_OIDC_REDIRECT_URI": "https://sso.example.org/cb"}), loopbackResolver)
	if err != nil || !plain.SingleSignOnOrigin.IsZero() {
		t.Fatalf("without a public URL the callback is Node's business: %v %v", plain.SingleSignOnOrigin, err)
	}
	unset, err := LoadWith(lookup(map[string]string{"LANTERN_PUBLIC_URL": "https://lantern.example.org"}), loopbackResolver)
	if err != nil || !unset.SingleSignOnOrigin.IsZero() {
		t.Fatalf("an unset callback must leave single sign-on unverified: %v %v", unset.SingleSignOnOrigin, err)
	}
}

func TestInactiveNativeSingleSignOnDoesNotRequireACallbackOrigin(t *testing.T) {
	for _, selection := range []string{"standalone", "all,oidc"} {
		for _, enabled := range []string{"", "off", "false", "on"} {
			cfg, err := LoadWith(lookup(map[string]string{
				"LANTERN_NATIVE_ROUTES":     selection,
				"LANTERN_PUBLIC_URL":        "http://127.0.0.1:48030",
				"LANTERN_OIDC":              enabled,
				"LANTERN_OIDC_ISSUER":       "http://127.0.0.1:48031",
				"LANTERN_OIDC_CLIENT_ID":    "fixture",
				"LANTERN_OIDC_REDIRECT_URI": "/invalid-callback",
			}), loopbackResolver)
			if err != nil || !cfg.SingleSignOnOrigin.IsZero() {
				t.Errorf("selection %q, LANTERN_OIDC=%q: callback origin %v, error %v", selection, enabled, cfg.SingleSignOnOrigin, err)
			}
		}
	}
}

func TestReadyNativeSingleSignOnRequiresThePublicCallbackOrigin(t *testing.T) {
	values := map[string]string{
		"LANTERN_NATIVE_ROUTES":     "standalone",
		"LANTERN_PUBLIC_URL":        "http://127.0.0.1:48030",
		"LANTERN_OIDC":              "on",
		"LANTERN_OIDC_ISSUER":       "http://127.0.0.1:48031",
		"LANTERN_OIDC_CLIENT_ID":    "fixture",
		"LANTERN_OIDC_REDIRECT_URI": "http://127.0.0.1:48031/api/auth/oidc/callback",
	}
	if _, err := LoadWith(lookup(values), loopbackResolver); err == nil {
		t.Fatal("startup accepted a ready provider with a different callback origin")
	}
	values["LANTERN_OIDC_REDIRECT_URI"] = "http://127.1:48030/api/auth/oidc/callback"
	cfg, err := LoadWith(lookup(values), loopbackResolver)
	if err != nil || cfg.SingleSignOnOrigin != cfg.PublicOrigin {
		t.Fatalf("canonical callback origin %v, public origin %v, error %v", cfg.SingleSignOnOrigin, cfg.PublicOrigin, err)
	}
}

func TestSingleSignOnCallbackErrorsOmitConfiguredURLs(t *testing.T) {
	for _, redirect := range []string{
		"https://fixture-user@callback.example.org/private-path?tag=fixture-query#fixture-fragment",
		"https://callback.example.org:invalid/private-path?tag=fixture-query#fixture-fragment",
		"/private-path?tag=fixture-query#fixture-fragment",
	} {
		_, err := LoadWith(lookup(map[string]string{
			"LANTERN_PUBLIC_URL":        "https://public.example.org",
			"LANTERN_OIDC_REDIRECT_URI": redirect,
		}), loopbackResolver)
		if err == nil || !strings.Contains(err.Error(), "LANTERN_OIDC_REDIRECT_URI") {
			t.Errorf("expected a callback setting error, got %v", err)
			continue
		}
		for _, part := range []string{"fixture-user", "callback.example.org", "public.example.org", "private-path", "fixture-query", "fixture-fragment"} {
			if strings.Contains(err.Error(), part) {
				t.Errorf("configuration error disclosed a URL component: %q", part)
			}
		}
	}
}

func TestEveryInvalidValueIsReportedAtOnce(t *testing.T) {
	_, err := Load(lookup(map[string]string{
		"LANTERN_UPSTREAM":       "http://example.org",
		"LANTERN_MAX_BODY_BYTES": "lots",
	}))
	if err == nil {
		t.Fatal("expected an error")
	}
	lines := strings.Split(err.Error(), "\n")
	if len(lines) != 2 || !strings.HasPrefix(lines[0], "LANTERN_UPSTREAM:") || !strings.HasPrefix(lines[1], "LANTERN_MAX_BODY_BYTES:") {
		t.Fatalf("error %q", err)
	}
}

func TestAppleDistributionSettings(t *testing.T) {
	defaults, err := Load(lookup(nil))
	if err != nil || defaults.AppleReleaseDir != "" || defaults.AppleSourceStateDir != "" || defaults.AppleEnterpriseEnabled {
		t.Fatalf("apple defaults: %+v %v", defaults, err)
	}
	cfg, err := LoadWith(lookup(map[string]string{
		"LANTERN_PUBLIC_URL":               "https://lantern.example.net",
		"LANTERN_APPLE_RELEASE_DIR":        "/srv/lantern/apple-release",
		"LANTERN_APPLE_SOURCE_STATE_DIR":   "/srv/lantern/apple-source",
		"LANTERN_APPLE_ENTERPRISE_ENABLED": "true",
		"LANTERN_ANDROID_RELEASE_DIR":      "/srv/lantern/android-release",
	}), loopbackResolver)
	if err != nil || cfg.AppleReleaseDir != "/srv/lantern/apple-release" || cfg.AppleSourceStateDir != "/srv/lantern/apple-source" ||
		!cfg.AppleEnterpriseEnabled || cfg.AndroidReleaseDir != "/srv/lantern/android-release" {
		t.Fatalf("apple settings: %+v %v", cfg, err)
	}
	for value, want := range map[string]bool{
		"true": true, "": false, "false": false, "True": false, "TRUE": false, "1": false, "yes": false, " true": false, "true ": false,
	} {
		parsed, err := Load(lookup(map[string]string{"LANTERN_APPLE_ENTERPRISE_ENABLED": value}))
		if err != nil || parsed.AppleEnterpriseEnabled != want {
			t.Errorf("LANTERN_APPLE_ENTERPRISE_ENABLED=%q: %v %v, want %v", value, parsed.AppleEnterpriseEnabled, err, want)
		}
	}
	for name, values := range map[string]map[string]string{
		"relative release directory": {"LANTERN_PUBLIC_URL": "https://lantern.example.net", "LANTERN_APPLE_RELEASE_DIR": "relative/release"},
		"missing public origin":      {"LANTERN_APPLE_RELEASE_DIR": "/srv/lantern/apple-release"},
		"http public origin":         {"LANTERN_PUBLIC_URL": "http://lantern.example.net", "LANTERN_APPLE_RELEASE_DIR": "/srv/lantern/apple-release"},
		"relative source directory":  {"LANTERN_APPLE_SOURCE_STATE_DIR": "relative/source"},
	} {
		_, err := LoadWith(lookup(values), loopbackResolver)
		if err == nil {
			t.Fatalf("%s: accepted %v", name, values)
		}
	}
	if _, err := LoadWith(lookup(map[string]string{
		"LANTERN_APPLE_RELEASE_DIR": "/srv/lantern/apple-release",
		"LANTERN_PUBLIC_URL":        "http://alice:hunter2@lantern.example.net",
	}), loopbackResolver); err == nil || strings.Contains(err.Error(), "hunter2") || strings.Contains(err.Error(), "alice") {
		t.Fatalf("apple origin error leaked credentials: %v", err)
	}
	if cfg, err := LoadWith(lookup(map[string]string{
		"LANTERN_APPLE_SOURCE_STATE_DIR": "/srv/lantern/apple-source",
	}), loopbackResolver); err != nil || cfg.AppleReleaseDir != "" || cfg.AppleSourceStateDir != "/srv/lantern/apple-source" {
		t.Fatalf("source state without release: %+v %v", cfg, err)
	}
	for _, originValue := range []string{
		"https://lantern.example.net.",
		"https://lantern.example.net.:8443",
		"https://media_box.example.net:8443",
		"https://media_box.example.net",
		"https://-lantern.example.net",
		"https://lantern-.example.net",
		"https://lantern.127.1",
	} {
		if _, err := LoadWith(lookup(map[string]string{
			"LANTERN_PUBLIC_URL":        originValue,
			"LANTERN_APPLE_RELEASE_DIR": "/srv/lantern/apple-release",
		}), loopbackResolver); err == nil || !strings.Contains(err.Error(), "LANTERN_APPLE_RELEASE_DIR") {
			t.Errorf("apple origin %q: %v", originValue, err)
		}
	}
	for originValue, host := range map[string]string{
		"https://lantern.example.net":      "lantern.example.net",
		"https://lantern.example.net:8443": "lantern.example.net:8443",
		"https://[2001:db8::1]":            "[2001:db8::1]",
		"https://[2001:db8::1]:8443":       "[2001:db8::1]:8443",
		"https://192.0.2.10:8443":          "192.0.2.10:8443",
	} {
		cfg, err := LoadWith(lookup(map[string]string{
			"LANTERN_PUBLIC_URL":        originValue,
			"LANTERN_APPLE_RELEASE_DIR": "/srv/lantern/apple-release",
		}), loopbackResolver)
		if err != nil || cfg.PublicOrigin.String() != originValue || cfg.PublicOrigin.Host != host {
			t.Errorf("apple origin %q: %+v %v", originValue, cfg.PublicOrigin, err)
		}
	}
	for name, values := range map[string]map[string]string{
		"source and release overlap": {
			"LANTERN_PUBLIC_URL":             "https://lantern.example.net",
			"LANTERN_APPLE_RELEASE_DIR":      "/srv/lantern/apple",
			"LANTERN_APPLE_SOURCE_STATE_DIR": "/srv/lantern/apple/state",
		},
		"source overlaps static": {
			"LANTERN_PUBLIC_URL":             "https://lantern.example.net",
			"LANTERN_STATIC_CLIENT_DIR":      "/srv/lantern/www",
			"LANTERN_APPLE_SOURCE_STATE_DIR": "/srv/lantern/www",
		},
		"release overlaps static": {
			"LANTERN_PUBLIC_URL":        "https://lantern.example.net",
			"LANTERN_STATIC_CLIENT_DIR": "/srv/lantern/www/client",
			"LANTERN_APPLE_RELEASE_DIR": "/srv/lantern/www",
		},
	} {
		if _, err := LoadWith(lookup(values), loopbackResolver); err == nil || !strings.Contains(err.Error(), "overlaps") {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestAppleRootsAreComparedAfterResolvingLinksAndRelativePaths(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, directory := range []string{"www/state", "release", "private"} {
		if err := os.MkdirAll(filepath.Join(base, directory), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(base, "file"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	for link, target := range map[string]string{
		"link-www":     filepath.Join(base, "www"),
		"link-release": "release",
		"link-state":   filepath.Join(base, "www", "state"),
		"link-private": filepath.Join(base, "private"),
		"dangling":     filepath.Join(base, "missing"),
		"loop":         filepath.Join(base, "loop"),
	} {
		if err := os.Symlink(target, filepath.Join(base, link)); err != nil {
			t.Fatal(err)
		}
	}
	t.Chdir(base)
	at := func(parts ...string) string { return filepath.Join(append([]string{base}, parts...)...) }
	modes := map[string]os.FileMode{}
	for _, directory := range []string{"www", "www/state", "release", "private"} {
		info, err := os.Stat(at(directory))
		if err != nil {
			t.Fatal(err)
		}
		modes[directory] = info.Mode()
	}
	load := func(static, release, state string) error {
		values := map[string]string{"LANTERN_PUBLIC_URL": "https://lantern.example.net"}
		for name, value := range map[string]string{
			"LANTERN_STATIC_CLIENT_DIR":      static,
			"LANTERN_APPLE_RELEASE_DIR":      release,
			"LANTERN_APPLE_SOURCE_STATE_DIR": state,
		} {
			if value != "" {
				values[name] = value
			}
		}
		_, err := LoadWith(lookup(values), loopbackResolver)
		return err
	}
	for name, roots := range map[string][3]string{
		"relative static contains existing state":     {"www", "", at("www", "state")},
		"relative static contains future state":       {"www", "", at("www", "grants")},
		"unclean relative static contains release":    {"./private/../www", at("www", "ipa"), ""},
		"working directory static contains state":     {".", "", at("private")},
		"linked static contains state":                {at("link-www"), "", at("www", "state")},
		"static contains linked state":                {at("www"), "", at("link-state")},
		"static contains future state through a link": {at("www"), "", at("link-www", "grants")},
		"static contains future release through link": {at("www"), at("link-www", "ipa"), ""},
		"linked release contains future state":        {"", at("link-release"), at("release", "state")},
		"release contains future state through link":  {"", at("release"), at("link-release", "state")},
		"release equals linked state":                 {"", at("release"), at("link-release")},
		"state contains linked release":               {"", at("link-private", "release"), at("private")},
		"release inside relative static":              {"www", at("www", "state", "ipa"), at("private")},
		"static symlink-parent contains future state": {at("link-state") + "/..", "", at("www", "grants")},
		"static symlink-parent contains future rel":   {at("link-state") + "/..", at("www", "ipa"), ""},
		"release symlink-parent contains state":       {"", at("link-state") + "/..", at("www", "grants")},
		"relative static symlink-parent contains rel": {"link-state/..", at("www", "ipa"), ""},
		"relative static symlink-parent contains st":  {"link-state/..", "", at("www", "grants")},
	} {
		if err := load(roots[0], roots[1], roots[2]); err == nil || !strings.Contains(err.Error(), "overlaps") {
			t.Errorf("%s: %v", name, err)
		}
	}
	for name, roots := range map[string][3]string{
		"state through a missing link target": {at("www"), at("release"), at("dangling", "state")},
		"state through a link loop":           {at("www"), at("release"), at("loop", "state")},
		"state through a file":                {at("www"), at("release"), at("file", "state")},
		"static through a missing link":       {at("dangling"), at("release"), at("private")},
		"ambiguous parent after missing dir":  {at("www"), at("release"), at("missing") + "/../private"},
	} {
		if err := load(roots[0], roots[1], roots[2]); err == nil || !strings.Contains(err.Error(), "cannot be resolved to one directory") {
			t.Errorf("%s: %v", name, err)
		}
	}
	for name, roots := range map[string][3]string{
		"relative static beside private roots":  {"www", at("release"), at("private", "state")},
		"linked roots that stay apart":          {at("link-www"), at("link-release"), at("link-private")},
		"future roots beside each other":        {"www", at("future-release"), at("future-state")},
		"static alone needs no resolution":      {at("dangling"), "", ""},
		"similar names are different directory": {"www", at("www-release"), at("www-state")},
	} {
		if err := load(roots[0], roots[1], roots[2]); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
	for directory, mode := range modes {
		if info, err := os.Stat(at(directory)); err != nil || info.Mode() != mode {
			t.Errorf("resolution changed %s: %v %v", directory, info, err)
		}
	}
	for _, future := range []string{"future-release", "future-state", "www/grants", "www/ipa"} {
		if _, err := os.Lstat(at(future)); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("resolution created %s: %v", future, err)
		}
	}
}

func TestNativeRoutesNone(t *testing.T) {
	cfg, err := Load(lookup(map[string]string{"LANTERN_NATIVE_ROUTES": "none"}))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.NativeRoutes.All || len(cfg.NativeRoutes.Groups) != 0 || cfg.NativeRoutes.String() != "none" {
		t.Fatalf("none: %+v", cfg.NativeRoutes)
	}
}

func TestDemoRequiresTheExactValueTrue(t *testing.T) {
	cfg, err := Load(lookup(map[string]string{}))
	if err != nil || cfg.Demo {
		t.Fatalf("unset LANTERN_DEMO: demo %v, %v", cfg.Demo, err)
	}
	for value, want := range map[string]bool{
		"true": true, "": false, "false": false, "False": false, "FALSE": false, "0": false, "no": false,
		"off": false, "1": false, "yes": false, "on": false, "True": false, "TRUE": false, " true": false, "true ": false,
	} {
		for _, profile := range []string{"none", "standalone"} {
			cfg, err := Load(lookup(map[string]string{"LANTERN_NATIVE_ROUTES": profile, "LANTERN_DEMO": value}))
			if err != nil || cfg.Demo != want {
				t.Errorf("%s with LANTERN_DEMO=%q: demo %v, %v; want %v", profile, value, cfg.Demo, err, want)
			}
		}
	}
}

func TestNativeRoutesCanAddNotReadyGroupsToAll(t *testing.T) {
	for value, want := range map[string]NativeRoutes{
		"all":              {All: true},
		"all,vod":          {All: true, Groups: []string{"vod"}},
		"vod, all":         {All: true, Groups: []string{"vod"}},
		"all,vod,playback": {All: true, Groups: []string{"vod", "playback"}},
	} {
		got, err := nativeRoutes(value)
		if err != nil || got.All != want.All || !slices.Equal(got.Groups, want.Groups) {
			t.Errorf("%q: %+v %v, want %+v", value, got, err, want)
		}
		if again, _ := nativeRoutes(got.String()); again.All != got.All || !slices.Equal(again.Groups, got.Groups) {
			t.Errorf("%q does not survive String(): %q", value, got.String())
		}
	}
	for _, value := range []string{"all,all", "all,none", "all,", "none,vod"} {
		if _, err := nativeRoutes(value); err == nil {
			t.Errorf("%q was accepted", value)
		}
	}
}
func TestStandaloneProfileImpliesGoSchemaAndNoUpstream(t *testing.T) {
	for _, options := range []map[string]string{
		{"LANTERN_NATIVE_ROUTES": "standalone"},
		{"LANTERN_NATIVE_ROUTES": "standalone", "LANTERN_DEMO": "true"},
		{"LANTERN_NATIVE_ROUTES": "standalone", SchemaOwnerVariable: SchemaOwnerGo, "LANTERN_UPSTREAM": "none", "LANTERN_DEMO": "false"},
	} {
		cfg, err := Load(func(name string) string { return options[name] })
		if err != nil || cfg.Upstream != nil || cfg.SchemaOwner != SchemaOwnerGo || cfg.Demo != (options["LANTERN_DEMO"] == "true") ||
			!cfg.NativeRoutes.Standalone || cfg.NativeRoutes.All || cfg.NativeRoutes.String() != "standalone" {
			t.Fatalf("standalone config = %+v, %v", cfg, err)
		}
	}
	for name, value := range map[string]string{
		SchemaOwnerVariable: SchemaOwnerNode,
		"LANTERN_UPSTREAM":  "http://127.0.0.1:47988",
	} {
		options := map[string]string{"LANTERN_NATIVE_ROUTES": "standalone", name: value}
		if _, err := Load(func(name string) string { return options[name] }); err == nil {
			t.Fatalf("standalone accepted %s=%s", name, value)
		}
	}
	if _, err := nativeRoutes("standalone,preferences"); err == nil {
		t.Fatal("standalone was accepted as one of several groups")
	}
}
