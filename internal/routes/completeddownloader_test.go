package routes

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"lantern/internal/nodeenv"
)

func TestDownloaderBindingsCanonicalizeNodeAddressForms(t *testing.T) {
	hostID := strings.Repeat("a", 32)
	for _, test := range []struct{ kind, configured, canonical string }{
		{"qbittorrent", "HTTP:/127.1:080/a/.", "http://127.0.0.1/a/"},
		{"qbittorrent", "http://0x7f000001/a/%2e", "http://127.0.0.1/a/"},
		{"qbittorrent", "http://0177.0000.1", "http://127.0.0.1/"},
		{"qbittorrent", "http://127.1/a b", "http://127.0.0.1/a%20b/"},
		{"qbittorrent", "http://127.1/a%20b", "http://127.0.0.1/a%20b/"},
		{"qbittorrent", `http://127.1\a\b\..`, "http://127.0.0.1/a/"},
		{"qbittorrent", "http://127.1/?", "http://127.0.0.1/?"},
		{"qbittorrent", "http://127.1/#", "http://127.0.0.1/#"},
		{"qbittorrent", "http://Host.Example./", "http://host.example./"},
		{"qbittorrent", "http://name_/test#", "http://name_/test/#"},
		{"qbittorrent", "http://bücher.example/a b?", "http://xn--bcher-kva.example/a%20b/?"},
		{"qbittorrent", "http://[::ffff:127.0.0.1]:80", "http://[::ffff:7f00:1]/"},
		{"transmission", "http:/0x7f000001/a/%2E%2e/rpc///?#", "http://127.0.0.1/rpc?#"},
		{"deluge", `http:\0177.1\a\..\json//`, "http://127.0.0.1/json"},
		{"deluge", "http://NAME_/json", "http://name_/json"},
		{"deluge", "https://bücher.example./a b/json/#", "https://xn--bcher-kva.example./a%20b/json#"},
	} {
		t.Run(test.kind+"/"+test.configured, func(t *testing.T) {
			d := completedDownloader{config: nodeenv.CompletedDownloader{
				Kind: test.kind, QBURL: test.configured, TransmissionURL: test.configured, DelugeURL: test.configured,
				DelugeHost: hostID, DelugePassword: "fixture",
			}}
			target, err := d.endpoint()
			if err != nil || target.address != test.canonical {
				t.Fatalf("endpoint = %q, %v, want %q", target.address, err, test.canonical)
			}
			identity := test.canonical
			if test.kind == "deluge" {
				identity += "\n" + hostID
			}
			if want := digestText("lantern-downloader\n" + test.kind + "\n" + identity)[:32]; target.digest != want {
				t.Fatalf("binding = %s, want %s", target.digest, want)
			}
		})
	}
}

func TestQbittorrentBaseMarkersAffectBindingAndAllowRequests(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.RequestURI() {
		case "/path%20with%20spaces/api/v2/auth/login":
			w.Header().Set("Set-Cookie", "SID=fixture")
			fmt.Fprint(w, "Ok.")
		case "/path%20with%20spaces/api/v2/torrents/info?limit=1":
			fmt.Fprint(w, "[]")
		default:
			t.Errorf("unexpected qBittorrent request %s", r.URL.RequestURI())
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	d := newCompletedDownloader(nodeenv.CompletedDownloader{QBURL: server.URL + "/unused/../path with spaces?#"})
	defer d.client.CloseIdleConnections()
	target, err := d.endpoint()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := d.qbJSON(t.Context(), target, "torrents/info?limit=1"); err != nil {
		t.Fatal(err)
	}
}

func TestDelugePlainHTTPValidatesTheCanonicalHostLikeNode(t *testing.T) {
	for _, test := range []struct {
		address string
		ready   bool
	}{
		{"http://127.1/json", true},
		{"http://[::1]/json", true},
		{"http://[::ffff:7f00:1]/json", false},
		{"http://[fd00::1]/json", true},
		{"https://[::ffff:7f00:1]/json", true},
	} {
		d := completedDownloader{config: nodeenv.CompletedDownloader{
			Kind: "deluge", DelugeURL: test.address, DelugeHost: strings.Repeat("a", 32), DelugePassword: "fixture",
		}}
		if _, err := d.endpoint(); (err == nil) != test.ready {
			t.Errorf("%s readiness error = %v, want ready %t", test.address, err, test.ready)
		}
	}
}
