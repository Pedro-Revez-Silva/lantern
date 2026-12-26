package origin

import "testing"

func TestCanonicalMatchesBrowserSerialisation(t *testing.T) {
	cases := []struct {
		scheme, host, want string
	}{
		{"http", "lantern:4317", "http://lantern:4317"},
		{"http", "Lantern.Example.ORG", "http://lantern.example.org"},
		{"http", "lantern.example.org:80", "http://lantern.example.org"},
		{"http", "lantern.example.org:443", "http://lantern.example.org:443"},
		{"https", "lantern.example.org:443", "https://lantern.example.org"},
		{"https", "lantern.example.org:8443", "https://lantern.example.org:8443"},
		{"http", "127.0.0.1:4318", "http://127.0.0.1:4318"},
		{"http", "[::1]:4317", "http://[::1]:4317"},
		{"http", "[::1]", "http://[::1]"},
		{"HTTP", "lantern:080", "http://lantern"},
		{"https", "[2001:DB8:0:0:0:0:0:1]", "https://[2001:db8::1]"},
		{"https", "[2001:db8:0:0:1:0:0:1]:443", "https://[2001:db8::1:0:0:1]"},
		{"http", "[::ffff:127.0.0.1]:4317", "http://[::ffff:7f00:1]:4317"},
		{"http", "[0:0:0:0:0:0:0:0]", "http://[::]"},
		{"http", "lantern.example.org.", "http://lantern.example.org."},
		{"http", "media_box.lan", "http://media_box.lan"},
		{"https", "lantern.0xg", "https://lantern.0xg"},
		{"https", "media.0x1z", "https://media.0x1z"},
	}
	for _, c := range cases {
		got, err := Canonical(c.scheme, c.host)
		if err != nil || got.String() != c.want {
			t.Errorf("Canonical(%q, %q) = %q, %v; want %q", c.scheme, c.host, got, err, c.want)
		}
	}
}

func TestCanonicalRefusesWhatIsNotAHost(t *testing.T) {
	for _, host := range []string{"", "user@lantern", "lantern/path", "lantern?q", "lantern#f", "lantern:99999", "lantern:0", ":4317", "lantern:port", "[lantern]", "[fe80::1%25eth0]", "127.1", "0x7f.0.0.1", "127.0.0.1.", "lantern.0x10", "lantern.0x", "lantern.0X1F", "lantern\\x", "lantérn"} {
		if got, err := Canonical("http", host); err == nil {
			t.Errorf("Canonical(http, %q) = %q, want an error", host, got)
		}
	}
	if _, err := Canonical("ftp", "lantern"); err == nil {
		t.Error("ftp accepted")
	}
}

func TestStrictAuthorityValidatesTheHostnameSeparatelyFromThePort(t *testing.T) {
	for _, authority := range []string{
		"lantern.example.net",
		"lantern.example.net:8443",
		"192.0.2.10",
		"192.0.2.10:8443",
		"[2001:db8::1]",
		"[2001:db8::1]:8443",
		"lantern.example.net:65535",
	} {
		if !StrictAuthority(authority) {
			t.Errorf("StrictAuthority(%q) = false, want true", authority)
		}
		canonical, err := Canonical("https", authority)
		if err != nil || canonical.Host != authority {
			t.Errorf("Canonical(https, %q) = %q, %v; want the same authority", authority, canonical.Host, err)
		}
	}
	for _, authority := range []string{
		"",
		"lantern.example.net.",
		"lantern.example.net.:8443",
		"lantern_app.example.net:8443",
		"-lantern.example.net:8443",
		"Lantern.example.net:8443",
		"lantern.example.net:",
		"lantern.example.net:0",
		"lantern.example.net:08443",
		"lantern.example.net:65536",
		"lantern.example.net:8443:1",
		"lantern.example.net:port",
		":8443",
		"[2001:db8::1]:",
		"[2001:db8::1]8443",
		"[2001:0db8::1]:8443",
		"[2001:db8::1",
		"2001:db8::1",
		"127.1:8443",
	} {
		if StrictAuthority(authority) {
			t.Errorf("StrictAuthority(%q) = true, want false", authority)
		}
	}
	for authority, want := range map[string][2]string{
		"lantern.example.net":      {"lantern.example.net", ""},
		"lantern.example.net:8443": {"lantern.example.net", "8443"},
		"[2001:db8::1]:8443":       {"[2001:db8::1]", "8443"},
		"[2001:db8::1]":            {"[2001:db8::1]", ""},
	} {
		host, port, ok := SplitAuthority(authority)
		if !ok || host != want[0] || port != want[1] {
			t.Errorf("SplitAuthority(%q) = %q, %q, %v", authority, host, port, ok)
		}
	}
}

func TestSplitAuthorityRefusesMalformedAuthorities(t *testing.T) {
	for _, authority := range []string{
		"",
		":8443",
		"lantern.example.net:",
		"lantern.example.net:8443:1",
		"lantern.example.net:0",
		"lantern.example.net:65536",
		"lantern.example.net:08443",
		"[2001:db8::1",
		"[2001:db8::1]:",
		"[2001:db8::1]8443",
	} {
		if host, port, ok := SplitAuthority(authority); ok || host != "" || port != "" {
			t.Errorf("SplitAuthority(%q) = %q, %q, %v", authority, host, port, ok)
		}
	}
}
