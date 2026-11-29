package routes

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"strings"
	"testing"

	"lantern/internal/jsjson"
	"lantern/internal/store/storetest"
)

func TestFileBindingReviewsSurviveRescansAndKeepSourceEvidence(t *testing.T) {
	f, root, _ := newScanFixture(t, "", false)
	path := scanWriteFixture(t, root, "Pioneers S01E03.mkv")
	scanWriteFixture(t, root, "Pioneers S01E03.en.srt")
	scanPost(t, f, "{}", 200)
	fileID := "file-" + digestText(path)[:24]
	storetest.Exec(t, f.raw, "UPDATE titles SET age_rating=12")
	storetest.Exec(t, f.raw, "INSERT INTO titles (id,name,kind,age_rating) VALUES ('destination','Destination','movie',12)")
	post := func(path, body string, status int) string {
		t.Helper()
		got, reply := f.send(http.MethodPost, "/api/manage/file-bindings/"+path, ownerToken, body)
		if got != status {
			t.Fatalf("%s: got %d %s, want %d", path, got, reply, status)
		}
		return reply
	}
	payload := fmt.Sprintf(`{"fileId":%q,"expectedRevision":0,"targetTitleId":"destination","targetEpisodeId":null,"note":"  checked  "}`, fileID)
	var review bindingPreview
	if err := json.Unmarshal([]byte(post("previews", payload, 201)), &review); err != nil {
		t.Fatal(err)
	}
	if review.Change != "series-to-movie" || review.Note != "checked" || review.Expires-review.Created != 600000 || review.From == nil || review.To == nil {
		t.Fatalf("preview: %+v", review)
	}
	info, err := statPath(path)
	if err != nil {
		t.Fatal(err)
	}
	physical := scanIdentityOf(info)
	digestInput, err := jsjson.Marshal([]any{"file-binding-v1", review.ID, "owner", "home", fileID, 0, review.From.TitleID, review.From.EpisodeID,
		"destination", nil, physical.device, physical.inode, physical.size, physical.mtime, "checked", review.Expires})
	if err != nil || digestText(string(digestInput)) != review.Digest {
		t.Fatal("review digest differs", err)
	}
	confirm := fmt.Sprintf(`{"digest":%q,"acknowledge":true}`, review.Digest)
	route := "previews/" + review.ID + "/confirm"
	wrong := post(route, strings.Replace(confirm, review.Digest, strings.Repeat("a", 64), 1), 409)
	if !strings.Contains(wrong, bindingReviewMismatch) {
		t.Fatal(wrong)
	}
	reply := post(route, confirm, 200)
	if !strings.Contains(reply, `"replayed":false`) {
		t.Fatal(reply)
	}
	replay := post(route, confirm, 200)
	if !strings.Contains(replay, `"replayed":true`) {
		t.Fatal(replay)
	}
	scanAssertCount(t, f, "SELECT count(*) FROM file_binding_corrections WHERE file_id=? AND action='correct' AND to_title_id='destination' AND revision=1", 1, fileID)
	scanAssertCount(t, f, "SELECT count(*) FROM file_episode_sources WHERE file_id=?", 1, fileID)
	scanAssertCount(t, f, "SELECT count(*) FROM subtitles WHERE file_id=?", 1, fileID)
	scanPost(t, f, "{}", 200)
	scanAssertCount(t, f, "SELECT count(*) FROM files WHERE id=? AND title_id='destination' AND episode_id IS NULL AND present=1", 1, fileID)
	scanAssertCount(t, f, "SELECT count(*) FROM file_binding_corrections WHERE file_id=?", 1, fileID)
	for _, request := range []struct{ path, want string }{
		{"titles/destination", `"revision":1`},
		{"targets/destination", `"versions":1`},
		{"targets?q=%EF%BC%A4estination", `"name":"Destination"`},
	} {
		status, body := f.send(http.MethodGet, "/api/manage/file-bindings/"+request.path, ownerToken, "")
		if status != 200 || !strings.Contains(body, request.want) {
			t.Fatal(status, body)
		}
	}
}

func TestFileBindingConfirmRejectsAChangedPhysicalSource(t *testing.T) {
	f, root, _ := newScanFixture(t, "", false)
	path := scanWriteFixture(t, root, "Film.mp4")
	scanPost(t, f, "{}", 200)
	storetest.Exec(t, f.raw, "UPDATE titles SET age_rating=12")
	storetest.Exec(t, f.raw, "INSERT INTO titles (id,name,kind,age_rating) VALUES ('other','Other','movie',12)")
	file := "file-" + digestText(path)[:24]
	input := fmt.Sprintf(`{"fileId":%q,"expectedRevision":0,"targetTitleId":"other","targetEpisodeId":null}`, file)
	status, body := f.send(http.MethodPost, "/api/manage/file-bindings/previews", ownerToken, input)
	if status != 201 {
		t.Fatal(status, body)
	}
	var review bindingPreview
	if err := json.Unmarshal([]byte(body), &review); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("changed physical content"), 0o600); err != nil {
		t.Fatal(err)
	}
	status, body = f.send(http.MethodPost, "/api/manage/file-bindings/previews/"+review.ID+"/confirm", ownerToken, fmt.Sprintf(`{"digest":%q,"acknowledge":true}`, review.Digest))
	if status != 409 || !strings.Contains(body, "changed on disk") {
		t.Fatal(status, body)
	}
	scanAssertCount(t, f, "SELECT count(*) FROM file_binding_current", 0)
	scanAssertCount(t, f, "SELECT count(*) FROM file_binding_corrections", 0)
	scanAssertCount(t, f, "SELECT count(*) FROM media_claims", 0)
}
