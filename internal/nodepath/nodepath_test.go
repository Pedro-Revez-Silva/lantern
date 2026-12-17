package nodepath

import (
	"encoding/json"
	"net/http"
	"os"
	"testing"
)

func TestPathnameRemovesDotSegmentsLikeTheWHATWGParser(t *testing.T) {
	cases := map[string]string{
		"/api/preferences":          "/api/preferences",
		"/api/./preferences":        "/api/preferences",
		"/api/x/../preferences":     "/api/preferences",
		"/api/%2e/preferences":      "/api/preferences",
		"/api/x/%2E%2e/preferences": "/api/preferences",
		"/api/preferences/.":        "/api/preferences/",
		"/api/preferences/x/..":     "/api/preferences/",
		"/../api/preferences":       "/api/preferences",
		"/api/preferenc%65s":        "/api/preferenc%65s",
		"/api//preferences":         "/api//preferences",
	}
	for raw, want := range cases {
		request, err := http.NewRequest(http.MethodGet, "http://lantern.test"+raw, nil)
		if err != nil {
			t.Fatal(err)
		}
		if got := Pathname(request); got != want {
			t.Errorf("%s: got %s, want %s", raw, got, want)
		}
	}
	if path, ok := APIPath("/api/preferences/"); !ok || path != "preferences" {
		t.Fatalf("APIPath: %q %v", path, ok)
	}
	if _, ok := APIPath("/apipreferences"); ok {
		t.Fatal("a path outside /api/ was accepted")
	}
}

func TestDecodableMatchesNodesDecodeURIComponent(t *testing.T) {
	raw, err := os.ReadFile("testdata/node-decode.json")
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		Node  string
		Cases [][2]any
	}
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatal(err)
	}
	if file.Node != "v24.22.3" || len(file.Cases) < 3000 {
		t.Fatalf("unexpected case file: %s with %d cases", file.Node, len(file.Cases))
	}
	for _, c := range file.Cases {
		input, want := c[0].(string), c[1].(bool)
		if got := Decodable(input); got != want {
			t.Errorf("%q: Decodable=%v, Node decodeURIComponent succeeds=%v", input, got, want)
		}
	}
}

func TestExtMatchesNodePOSIXNames(t *testing.T) {
	for name, want := range map[string]string{
		".mp4": "", "/downloads/.mp4": "", "show/.flac/": "",
		"show/.hidden.mp4": ".mp4", "show/..mp4": ".mp4",
		".": "", "..": "", "...": ".", "film.": ".", "film.mp4": ".mp4",
	} {
		if got := Ext(name); got != want {
			t.Errorf("Ext(%q) = %q, want %q", name, got, want)
		}
	}
}

func TestAppleAppMatchesOnlyTheReservedNamespace(t *testing.T) {
	for pathname, want := range map[string]bool{
		"/api/apple-app":              true,
		"/api/apple-app/release":      true,
		"/API/Apple-App/release":      true,
		"/%61pi/%61pple-app/x":        true,
		"//api/apple-app/release":     true,
		"/api//apple-app/release":     true,
		"///api///apple-app/manifest": true,
		"":                            false,
		"/":                           false,
		"/api":                        false,
		"/apple-app":                  false,
		"/other/apple-app/release":    false,
		"/api/android-app/release":    false,
		"/%zz/apple-app/release":      false,
		"/api/%zz/release":            false,
	} {
		if got := AppleApp(pathname); got != want {
			t.Errorf("AppleApp(%q) = %v, want %v", pathname, got, want)
		}
	}
}
