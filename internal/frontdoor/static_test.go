package frontdoor

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestStaticClientServesDocumentsAndLeavesServerRoutesAlone(t *testing.T) {
	dir := t.TempDir()
	for name, content := range map[string]string{
		shellFile:     "<html>shell</html>",
		notFoundFile:  "<html>not found</html>",
		routeManifest: `{"documents":["/","/browse","/library","/title/$id"],"server":["/api/$","/System/$","/Library/$"]}`,
		"favicon.svg": "<svg />",
		"assets/x.js": "void 0;",
	} {
		path := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	outside := filepath.Join(t.TempDir(), "private.css")
	if err := os.WriteFile(outside, []byte("private text"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(dir, "private.css")); err != nil {
		t.Fatal(err)
	}
	static, err := OpenStaticClient(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { static.Close() })
	server := httptest.NewServer(New(Options{Static: static, Logger: quietLogger()}))
	t.Cleanup(server.Close)
	client := server.Client()
	client.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	const html = "text/html; charset=utf-8"
	const shell = "<html>shell</html>"
	const missing = "<html>not found</html>"
	for _, c := range []struct {
		method, path, accept string
		status               int
		kind, cache, length  string
		body, redirect       string
	}{
		{"GET", "/", "", 200, html, "", "", shell, ""},
		{"GET", "/%62rowse", "", 200, html, "", "", shell, ""},
		{"GET", "/library", "", 200, html, "", "", shell, ""},
		{"GET", "/library/Refresh", "", 404, html, "", "", missing, ""},
		{"GET", "/%4cibrary/Refresh", "", 404, html, "", "", missing, ""},
		{"GET", "/title/some%2Ftitle", "", 200, html, "", "", shell, ""},
		{"HEAD", "/title/test", "", 200, html, "", "", "", ""},
		{"GET", "/some/unknown", "", 404, html, "", "", missing, ""},
		{"GET", "/private.css", "", 404, html, "", "", missing, ""},
		{"GET", "/_shell.html", "", 404, html, "", "", missing, ""},
		{"GET", "/_not-found.html", "", 404, html, "", "", missing, ""},
		{"GET", "/.lantern-routes.json", "", 404, html, "", "", missing, ""},
		{"GET", "/title//test/?z=%20&z=~&n", "", 307, "", "", "", "", "/title/test?z=+&z=%7E&n="},
		{"GET", "/missing/", "", 307, "", "", "", "", "/missing"},
		{"GET", "//browse?a=%20", "", 308, "", "", "", "", server.URL + "/browse?a=+"},
		{"GET", "/browse", "application/json", 406, "application/json", "", "49", `{"error":"Only HTML requests are supported here"}`, ""},
		{"GET", "/%FF", "", 400, "text/plain; charset=UTF-8", "", "11", "Invalid URL", ""},
		{"GET", "/favicon.svg", "", 200, "image/svg+xml", "public,max-age=3600", "7", "<svg />", ""},
		{"GET", "/assets/x.js", "", 200, "text/javascript", "public,max-age=31536000,immutable", "7", "void 0;", ""},
		{"HEAD", "/assets/x.js", "", 200, "text/javascript", "public,max-age=31536000,immutable", "7", "", ""},
		{"GET", "/%61ssets/x.js", "", 200, "text/javascript", "public,max-age=3600", "7", "void 0;", ""},
	} {
		t.Run(c.method+" "+c.path, func(t *testing.T) {
			request, err := http.NewRequest(c.method, server.URL+c.path, nil)
			if err != nil {
				t.Fatal(err)
			}
			request.Header.Set("Accept", c.accept)
			request.Header.Set("Accept-Encoding", "gzip, br")
			request.Header.Set("Range", "bytes=0-1")
			request.Header.Set("If-None-Match", "*")
			answer, err := client.Do(request)
			if err != nil {
				t.Fatal(err)
			}
			defer answer.Body.Close()
			body, err := io.ReadAll(answer.Body)
			if err != nil {
				t.Fatal(err)
			}
			h := answer.Header
			if answer.StatusCode != c.status || h.Get("Content-Type") != c.kind || h.Get("Cache-Control") != c.cache ||
				h.Get("Content-Length") != c.length || h.Get("Location") != c.redirect || string(body) != c.body {
				t.Fatalf("got %s (%v) %q", answer.Status, h, body)
			}
			if h.Get("Content-Encoding") != "" || h.Get("Set-Cookie") != "" ||
				h.Get("ETag") != "" || h.Get("Last-Modified") != "" {
				t.Fatalf("unexpected headers: %v", h)
			}
		})
	}
	for _, path := range []string{"/api/health", "/api/unported", "/System/Info/Public", "/Library/Refresh"} {
		request := httptest.NewRequest(http.MethodGet, "http://lantern.test"+path, nil)
		if _, claimed := static.claim(request); claimed {
			t.Fatalf("static client claimed %s", path)
		}
	}
}

func TestStaticClientRefusesAnIncompleteBuild(t *testing.T) {
	if client, err := OpenStaticClient(t.TempDir()); err == nil {
		client.Close()
		t.Fatal("an empty static client directory was accepted")
	} else if !strings.Contains(err.Error(), shellFile) {
		t.Fatal(err)
	}
}
