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
