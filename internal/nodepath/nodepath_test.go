package nodepath

import (
	"net/http"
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
