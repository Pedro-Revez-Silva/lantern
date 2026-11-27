package routes

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"lantern/internal/store/storetest"
)

func TestVODVersionListKeepsVersionAndOrdinaryProgressOnTheirOwnSource(t *testing.T) {
	f := newVodFixture(t)
	second := filepath.Join(filepath.Dir(f.moviePath), "second.mp4")
	if err := os.WriteFile(second, f.movie, 0600); err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, f.raw, "INSERT INTO files (id,title_id,path,mime,library_id) VALUES ('second','film',?,'video/mp4','films')", second)
	status, body := f.send("POST", "/api/media-versions/film/progress", ownerToken, `{"itemId":"film","fileId":"second","position":9,"duration":60,"completed":false,"sessionKey":"version-test-session"}`)
	if status != 200 {
		t.Fatalf("progress returned %d %s", status, body)
	}
	type resume struct {
		Position float64 `json:"position"`
		Basis    string  `json:"basis"`
	}
	list := func() (string, string, []resume) {
		t.Helper()
		status, body := f.send("GET", "/api/media-versions/film", ownerToken, "")
		var old struct {
			Default  string `json:"defaultFileId"`
			Selected string `json:"selectedFileId"`
			Versions []struct {
				Resume resume `json:"resume"`
			} `json:"versions"`
		}
		if err := json.Unmarshal([]byte(body), &old); status != 200 || err != nil || len(old.Versions) != 2 {
			t.Fatalf("versions returned %d %s: %v", status, body, err)
		}
		return old.Default, old.Selected, []resume{old.Versions[0].Resume, old.Versions[1].Resume}
	}
	defaultFile, selected, progress := list()
	if defaultFile != "movie" || selected != "second" || progress[0] != (resume{0, "none"}) || progress[1] != (resume{9, "version"}) {
		t.Fatalf("version-aware progress means %q %q %+v", defaultFile, selected, progress)
	}
	storetest.Exec(t, f.raw, "UPDATE progress SET position=12,activity_order=activity_order+1 WHERE item_id='film'")
	defaultFile, selected, progress = list()
	if defaultFile != "movie" || selected != "movie" || progress[0] != (resume{12, "legacy"}) || progress[1] != (resume{0, "none"}) {
		t.Fatalf("ordinary progress means %q %q %+v", defaultFile, selected, progress)
	}
}
