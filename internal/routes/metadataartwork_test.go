package routes

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"lantern/internal/api"
	"lantern/internal/store/storetest"
)

func TestStoredMetadataArtworkChecksTitleVisibilityAndCurrentHash(t *testing.T) {
	f := newFixture(t)
	storetest.Exec(t, f.raw, "CREATE TABLE artwork_blobs (sha256 TEXT PRIMARY KEY,mime TEXT,size INTEGER,bytes BLOB)")
	storetest.Exec(t, f.raw, "CREATE TABLE title_artwork (title_id TEXT,slot TEXT,sha256 TEXT)")
	const hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	path := "/api/artwork/metadata-film/poster/" + hash[:32]
	storetest.Exec(t, f.raw, "INSERT INTO titles(id,name,kind,age_rating,poster) VALUES ('metadata-film','Film','movie',15,?)", path)
	storetest.Exec(t, f.raw, "INSERT INTO artwork_blobs VALUES (?,'image/png',4,?)", hash, []byte("test"))
	storetest.Exec(t, f.raw, "INSERT INTO title_artwork VALUES ('metadata-film','poster',?)", hash)

	for _, tc := range []struct {
		method, token, tag string
		status             int
		body, length       string
	}{
		{"GET", ownerToken, "", 200, "test", "4"},
		{"HEAD", ownerToken, "", 200, "", "4"},
		{"GET", ownerToken, `"` + hash + `"`, 304, "", ""},
		{"GET", memberToken, "", 404, `{"error":"This title is not available for this profile."}`, "57"},
		{"POST", ownerToken, "", 405, `{"error":"Artwork is read-only."}`, "33"},
	} {
		r := httptest.NewRequest(tc.method, path, nil)
		r.Header.Set("Cookie", "lantern_device="+tc.token)
		r.Header.Set("X-Lantern-Request", "1")
		r.Header.Set("If-None-Match", tc.tag)

		if _, ok := f.router.Claim(r); ok {
			t.Fatal("all enabled unreviewed artwork")
		}
		router, disabled, err := api.NewRouter(t.Context(), f.kernel, []api.Route{metadataArtworkRoute()}, api.Selection{Groups: []string{artworkGroup}})
		if err != nil || len(disabled) != 0 {
			t.Fatal(err, disabled)
		}
		handler, ok := router.Claim(r)
		if !ok {
			t.Fatalf("%s was not claimed", tc.method)
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		expect(t, w.Code, w.Body.String(), tc.status, tc.body)
		if w.Header().Get("Content-Length") != tc.length {
			t.Fatalf("%s: content length %q, want %q", tc.method, w.Header().Get("Content-Length"), tc.length)
		}
		if tc.status == http.StatusOK && (w.Header().Get("ETag") != `"`+hash+`"` || w.Header().Get("Cache-Control") != "private, no-cache" || w.Header().Get("Cross-Origin-Resource-Policy") != "same-origin") {
			t.Fatal(w.Header())
		}
	}
}
