package routes

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lantern/internal/store/storetest"
)

func TestCombinedBrowseIssuesActorBoundTokensAndChecksProvenance(t *testing.T) {
	f, root, _ := newScanFixture(t, "", true)
	scanWriteFixture(t, root, "A/B.mkv")
	fresh := scanWriteFixture(t, root, "new.mp4")
	known := scanWriteFixture(t, root, "known.MP4")
	linked := scanWriteFixture(t, root, "unproven.mkv")
	for path, target := range map[string]string{"copy.mkv": linked, "alias.MP4": known} {
		if err := os.Link(target, filepath.Join(root, path)); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(fresh, filepath.Join(root, "symlink.mp4")); err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, f.raw, "INSERT INTO titles(id,name,kind) VALUES ('show','Show','series')")
	storetest.Exec(t, f.raw, "INSERT INTO files(id,title_id,path,mime) VALUES ('known','show',?,'video/mp4')", known)
	stat, err := statPath(known)
	if err != nil {
		t.Fatal(err)
	}
	identity := scanIdentityOf(stat)
	storetest.Exec(t, f.raw,
		"INSERT INTO catalogued_file_identities VALUES ('known',?,?,?,?,?)",
		known, identity.device, identity.inode, identity.size, identity.mtime)

	base := "/api/manage/combined-episodes/"
	status, body := f.send(http.MethodGet, base+"libraries", memberToken, "")
	expect(t, status, body, 403, `{"error":"This action requires the household owner."}`)
	status, body = f.send(http.MethodGet, base+"/%6cibraries/", ownerToken, "")
	var roots struct {
		Libraries []combinedLibraryDTO `json:"libraries"`
	}
	if status != 200 || json.Unmarshal([]byte(body), &roots) != nil || len(roots.Libraries) != 1 ||
		roots.Libraries[0].ID != "films" || !bindingPreviewID.MatchString(roots.Libraries[0].Root) {
		t.Fatalf("unexpected library roots: %d %s", status, body)
	}
	directory := base + "directories/" + roots.Libraries[0].Root
	status, body = f.send(http.MethodGet, directory+"?cursor=", ownerToken, "")
	expect(t, status, body, 400, `{"error":"Choose a page of this folder."}`)
	status, body = f.send(http.MethodGet, directory, ownerToken, "")
	var page struct {
		Entries []struct {
			Name, Status, ConversionToken, Token string
		}
	}
	if status != 200 || json.Unmarshal([]byte(body), &page) != nil || len(page.Entries) != 6 {
		t.Fatalf("unexpected directory: %d %s", status, body)
	}
	entries := page.Entries
	if entries[0].Name != "A" || entries[0].Token == "" ||
		entries[1].Name != "alias.MP4" || entries[1].Status != "catalogued" || entries[1].ConversionToken != "" ||
		entries[2].Name != "copy.mkv" || entries[2].Status != "linked" ||
		entries[3].Name != "known.MP4" || !bindingPreviewID.MatchString(entries[3].ConversionToken) ||
		entries[4].Name != "new.mp4" || !bindingPreviewID.MatchString(entries[4].Token) ||
		entries[5].Name != "unproven.mkv" || entries[5].Status != "linked" {
		t.Fatalf("unexpected provenance: %+v", entries)
	}
	var data string
	if err := f.raw.QueryRow("SELECT data FROM combined_episode_staging WHERE id=?", entries[3].ConversionToken).Scan(&data); err != nil ||
		data != `{"purpose":"conversion","fileId":"known"}` {
		t.Fatalf("unexpected conversion data %q: %v", data, err)
	}
	if err := os.Rename(filepath.Join(root, "A"), filepath.Join(root, "old")); err != nil {
		t.Fatal(err)
	}
	scanWriteFixture(t, root, "A/C.mkv")
	status, body = f.send(http.MethodGet, base+"directories/"+entries[0].Token, ownerToken, "")
	expect(t, status, body, 409, `{"error":"This folder changed or is unavailable. Browse the library again."}`)
}

func TestCombinedCancelOnlyDeletesTheActorsPendingReview(t *testing.T) {
	f, root, _ := newScanFixture(t, "", false)
	pending, confirmed, foreign := strings.Repeat("1", 32), strings.Repeat("2", 32), strings.Repeat("3", 32)
	for _, review := range []struct {
		id, profile string
		confirmedAt any
	}{{pending, "owner", nil}, {confirmed, "owner", now}, {foreign, "member", nil}} {
		storetest.Exec(t, f.raw, `INSERT INTO combined_episode_staging
			(id,kind,profile_id,account_id,library_id,library_digest,path,relative,device,inode,size,mtime,created_at,expires_at,confirmed_at)
			VALUES (?,'preview',?,'home','films','digest',?,'source.mp4','1','2','3','4',?,?,?)`,
			review.id, review.profile, root+"/source.mp4", now, now+combinedReviewMS, review.confirmedAt)
	}
	base := "/api/manage/combined-episodes/conversions/"
	status, body := f.send(http.MethodPost, base+pending+"/cancel", ownerToken, `{"unexpected":true}`)
	expect(t, status, body, 400, invalid)
	for _, id := range []string{pending, pending, confirmed, foreign} {
		status, body := f.send(http.MethodPost, base+id+"/cancel", ownerToken, "{}")
		expect(t, status, body, 200, `{"ok":true}`)
	}
	scanAssertCount(t, f, "SELECT count(*) FROM combined_episode_staging WHERE id=?", 0, pending)
	scanAssertCount(t, f, "SELECT count(*) FROM combined_episode_staging", 2)
}
