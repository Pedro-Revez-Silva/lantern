package routes

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"lantern/internal/api"
	"lantern/internal/store/storetest"
)

func newCombinedReviewFixture(t *testing.T) (*fixture, string) {
	t.Helper()
	f, root, _ := newScanFixture(t, "", false)
	env := f.env
	env.Media.NativeCacheRoot = filepath.Join(t.TempDir(), "combined-cache")
	router, disabled, err := api.NewRouter(t.Context(), f.kernel,
		All(env), api.Selection{Groups: []string{LibraryScanGroup, "vod", CombinedReviewGroup}})
	if err != nil || len(disabled) != 0 {
		t.Fatalf("failed to start combined routes: %v %v", err, disabled)
	}
	f.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if handler, ok := router.Claim(r); ok {
			handler.ServeHTTP(w, r)
			return
		}
		w.WriteHeader(http.StatusTeapot)
	}))
	t.Cleanup(f.server.Close)
	return f, root
}

func TestCombinedReviewRegistersAndReplaysOnlyVerifiedRanges(t *testing.T) {
	f, root := newCombinedReviewFixture(t)
	path := filepath.Join(root, "source.mp4")
	realMovie(t, path)
	scanWriteFixture(t, root, "source.en.srt")
	storetest.Exec(t, f.raw, "INSERT INTO titles(id,name,kind,age_rating) VALUES ('show','Show','series',12)")
	storetest.Exec(t, f.raw, "INSERT INTO episodes VALUES ('one','show',1,1,'First'), ('two','show',1,2,'Second')")

	base := "/api/manage/combined-episodes/"
	status, body := f.send(http.MethodGet, base+"libraries", ownerToken, "")
	var libraries struct{ Libraries []combinedLibraryDTO }
	if status != 200 || json.Unmarshal([]byte(body), &libraries) != nil || len(libraries.Libraries) != 1 {
		t.Fatalf("failed to browse libraries: %d %s", status, body)
	}
	status, body = f.send(http.MethodGet, base+"directories/"+libraries.Libraries[0].Root, ownerToken, "")
	var directory struct{ Entries []combinedDirectoryVideo }
	if status != 200 || json.Unmarshal([]byte(body), &directory) != nil || len(directory.Entries) != 1 {
		t.Fatalf("failed to browse directory: %d %s", status, body)
	}
	candidate := *directory.Entries[0].Token
	status, body = f.send(http.MethodPost, base+"previews", ownerToken, `{"candidateId":"`+candidate+`","titleId":"show","evidence":" operator review ","ranges":[{"episodeId":"one","start":0.5,"end":2},{"episodeId":"two","start":3,"end":5.5}]}`)
	var preview combinedPreviewDTO
	if status != 201 || json.Unmarshal([]byte(body), &preview) != nil || len(preview.Ranges) != 2 || len(preview.Excluded) != 3 ||
		preview.Ranges[0].Effective.FirstFrame != 12 || preview.Ranges[1].Effective.EndFrame != 132 || preview.Excluded[1].After != float64(1) {
		t.Fatalf("failed to review ranges: %d %s", status, body)
	}
	scanAssertCount(t, f, "SELECT count(*) FROM files", 0)
	confirm := base + "previews/" + preview.ID.(string) + "/confirm"
	status, body = f.send(http.MethodPost, confirm, ownerToken, `{"digest":"`+strings.Repeat("0", 64)+`","acknowledge":true}`)
	expect(t, status, body, 409, `{"error":"This review does not match. Review the ranges again."}`)
	storetest.Exec(t, f.raw, "UPDATE episodes SET name='Edited' WHERE id='two'")
	digest := `{"digest":"` + preview.Digest.(string) + `","acknowledge":true}`
	status, body = f.send(http.MethodPost, confirm, ownerToken, digest)
	expect(t, status, body, 409, `{"error":"An episode changed since this review. Review the ranges again."}`)
	scanAssertCount(t, f, "SELECT count(*) FROM files", 0)
	storetest.Exec(t, f.raw, "UPDATE episodes SET name='Second' WHERE id='two'")
	status, body = f.send(http.MethodPost, confirm, ownerToken, digest)
	var receipt combinedReceipt
	if status != 200 || json.Unmarshal([]byte(body), &receipt) != nil || !receipt.Available || receipt.Replayed || len(receipt.Segments) != 2 {
		t.Fatalf("failed to confirm ranges: %d %s", status, body)
	}
	status, body = f.send(http.MethodPost, confirm, ownerToken, digest)
	var replay combinedReceipt
	if status != 200 || json.Unmarshal([]byte(body), &replay) != nil || !replay.Replayed || replay.SetID != receipt.SetID ||
		replay.Segments[0].ID != receipt.Segments[0].ID {
		t.Fatalf("failed to replay registration: %d %s", status, body)
	}
	status, body = f.send(http.MethodGet, base+"titles/show", ownerToken, "")
	var title combinedTitleRegistrations
	if status != 200 || json.Unmarshal([]byte(body), &title) != nil || len(title.Registrations) != 1 ||
		title.Registrations[0].SetID != receipt.SetID || !title.Registrations[0].Available ||
		title.Registrations[0].Segments[1].Duration != 2.5 {
		t.Fatalf("failed to list registration: %d %s", status, body)
	}
	scanAssertCount(t, f, "SELECT count(*) FROM files WHERE path=? AND episode_id IS NULL", 1, path)
	scanAssertCount(t, f, "SELECT count(*) FROM subtitles", 1)
	scanAssertCount(t, f, "SELECT count(*) FROM combined_episode_sets", 1)
	scanAssertCount(t, f, "SELECT count(*) FROM episode_file_segments", 2)
	scanAssertCount(t, f, "SELECT count(*) FROM media_claims", 0)
}
