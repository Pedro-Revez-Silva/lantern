package routes

import (
	"testing"
)

func TestEveryPathFormNodeTreatsAsACodeLookupIsCountedNatively(t *testing.T) {
	f := newFixture(t)
	missing := `{"error":"No pending TV connection matches this code."}`
	for range 30 {
		status, body := f.send("GET", "/api/tv-pairing/missing-code", ownerToken, "")
		expect(t, status, body, 404, missing)
	}
	for _, path := range []string{"/api/tv-pairing//", "/api/tv-pairing//x", "/api/tv-pairing/x/", "/api/tv-pairing/x//", "/api/tv-pairing/%2F"} {
		status, body := f.send("GET", path, ownerToken, "")
		expect(t, status, body, 429, `{"error":"Too many attempts. Please try again in a minute."}`)
	}
	if status, _ := f.send("GET", "/api/tv-pairing/", ownerToken, ""); status != 418 {
		t.Fatalf("tv-pairing/ is Node's unknown endpoint, not a code lookup: %d", status)
	}
}
