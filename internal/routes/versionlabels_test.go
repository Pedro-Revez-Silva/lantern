package routes

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
)

func TestVersionLabelWritesShareTheManagementLimitAndReturnHistory(t *testing.T) {
	root := t.TempDir()
	f := newFixtureWith(t, nodeenv.Options{Media: media.Options{MediaRoot: root, PlaybackCacheRoot: root + "-cache", LiveCacheRoot: root + "-live"}})
	path := filepath.Join(root, "film.mp4")
	if err := os.WriteFile(path, []byte("frame"), 0o600); err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, f.raw, "INSERT INTO titles (id,name,age_rating) VALUES ('film','Film',10)")
	storetest.Exec(t, f.raw, "INSERT INTO files (id,title_id,path,mime,library_id) VALUES ('file','film',?,'video/mp4','media')", path)
	post := func(data string) (int, string) {
		return f.send(http.MethodPost, "/api/media-versions/film/labels/file", ownerToken, data)
	}
	status, body := post(`{"label":"  Archive  ","edition":"extended","note":" Note ","expectedRevision":0}`)
	if status != 200 || !strings.Contains(body, `"label":"Archive","edition":"extended","note":"Note","revision":1`) || !strings.Contains(body, `"sizeBytes":5`) {
		t.Fatalf("label %d %s", status, body)
	}
	for _, route := range []string{"/api/media-versions/film/manage", "/api/media-versions/film/m%61nage", "/api/media-versions/film/manage/"} {
		gotStatus, gotBody := f.send(http.MethodGet, route, ownerToken, "")
		expect(t, gotStatus, gotBody, http.StatusOK, body)
	}
	status, body = f.send(http.MethodGet, "/api/media-versions/film/manage/unsupported", ownerToken, "")
	expect(t, status, body, http.StatusTeapot, "")
	status, body = f.send(http.MethodGet, "/api/media-versions/film/manage", memberToken, "")
	if status != http.StatusForbidden {
		t.Fatalf("non-administrator got %d: %s", status, body)
	}
	status, body = post(`{"label":"Archive","edition":"extended","note":"Note","expectedRevision":1}`)
	if status != 200 {
		t.Fatalf("no-op %d %s", status, body)
	}
	status, body = post(`{"label":null,"edition":null,"expectedRevision":0}`)
	expect(t, status, body, 409, `{"error":"This version label changed. Reload and review it again."}`)
	status, body = post(`{"label":null,"edition":null,"expectedRevision":1}`)
	if status != 200 || !strings.Contains(body, `"label":null,"edition":null,"note":null,"revision":2`) {
		t.Fatalf("clear %d %s", status, body)
	}
	var events string
	if err := f.raw.QueryRow("SELECT group_concat(action) FROM (SELECT action FROM media_version_events ORDER BY rowid)").Scan(&events); err != nil {
		t.Fatal(err)
	}
	if events != "label,clear" {
		t.Fatalf("events %s", events)
	}
	for i := 0; i < 6; i++ {
		status, body := f.send(http.MethodPost, "/api/media-versions/film/labels/file/unsupported", ownerToken, "{}")
		expect(t, status, body, http.StatusTeapot, "")
	}
	status, body = post(`{}`)
	expect(t, status, body, 429, `{"error":"Too many attempts. Please try again in a minute."}`)
}
