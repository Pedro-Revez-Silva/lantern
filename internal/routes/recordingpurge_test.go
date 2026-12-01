package routes

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lantern/internal/media"
	"lantern/internal/recordingcleanup"
	"lantern/internal/store/storetest"
)

type purgeTestFixture struct {
	*fixture
	services  *Services
	request   func(string, string, string, string) (int, string)
	hash      string
	published string
	outside   string
	hide      string
}

func newPurgeTestFixture(t *testing.T) *purgeTestFixture {
	t.Helper()
	f, services, lifecycle := cleanupFixture(t)
	schema, err := os.ReadFile("../store/migrations/004-first-use.sql")
	if err != nil {
		t.Fatal(err)
	}
	for _, table := range []string{"recording_purge_progress", "recording_purge_return_progress", "recording_purge_claims"} {
		storetest.Exec(t, f.raw, "DROP TABLE "+table)
	}
	sql := string(schema)
	first := strings.Index(sql, "CREATE TABLE IF NOT EXISTS recording_purge_policy (")
	last := strings.Index(sql, "CREATE TABLE IF NOT EXISTS recording_orphan_claims (")
	storetest.Exec(t, f.raw, sql[first:last])
	storetest.Exec(t, f.raw, "INSERT INTO recording_purge_policy(id,state,revision,dwell_ms) VALUES ('recordings','off',0,604800000)")
	storetest.Exec(t, f.raw, "INSERT INTO settings VALUES ('recording_purge_schema','1'),('recording_purge_return_schema','1')")
	services.cleanup.purgeHelper = os.Getenv("LANTERN_TEST_RECORDING_EFFECT_HELPER")
	if err := services.StartRecordingCleanup(t.Context(), f.kernel); err != nil {
		t.Fatal(err)
	}
	root := f.env.Media.RecordingsRoot
	data := []byte("purge fixture bytes")
	hash := media.ArchiveHash(data)
	path := filepath.Join(root, "assets", hash+".bin")
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(filepath.Dir(root), "outside")
	if err := os.WriteFile(outside, []byte("outside sentinel"), 0o600); err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, f.raw, "UPDATE dvr_fragments SET asset=? WHERE id='f1'", hash)
	policy, confirm := cleanupReview(t, lifecycle, "policy-previews", `{"action":"enable","expectedRevision":0}`)
	status, body := lifecycle("POST", "policy-previews/"+policy+"/confirm", ownerToken, confirm)
	cleanupObject(t, status, body, 200)
	preview, ack := cleanupReview(t, lifecycle, "hide-previews", fmt.Sprintf(`{"items":[{"id":%q,"revision":0}]}`, writeRecording))
	status, body = lifecycle("POST", "hide-previews/"+preview+"/confirm", ownerToken, ack)
	hide := cleanupObject(t, status, body, 200)["operation"].(map[string]any)["id"].(string)
	storetest.Exec(t, f.raw, "UPDATE dvr_recording_media SET updated_at=1 WHERE recording_id=?", writeRecording)
	request := func(method, path, token, body string) (int, string) {
		return f.send(method, "/api/"+recordingPurgePath+"/"+path, token, body)
	}
	preview, ack = cleanupReview(t, request, "policy-previews", `{"action":"enable","expectedRevision":0,"dwellDays":1}`)
	status, body = request("POST", "policy-previews/"+preview+"/confirm", ownerToken, ack)
	cleanupObject(t, status, body, 200)
	out := &purgeTestFixture{f, services, request, hash, path, outside, hide}
	t.Cleanup(func() {
		data, err := os.ReadFile(outside)
		if string(data) != "outside sentinel" || err != nil {
			t.Errorf("outside file changed: %q, %v", data, err)
		}
	})
	return out
}

func (f *purgeTestFixture) review(t *testing.T) (string, string) {
	t.Helper()
	return cleanupReview(t, f.request, "purge-previews", fmt.Sprintf(`{"items":[{"id":%q,"revision":1,"operationId":%q}],"note":"  reviewed  "}`, writeRecording, f.hide))
}

func TestRecordingPurgeDeletesOnlyExclusiveAssetAndReplays(t *testing.T) {
	if os.Getenv("LANTERN_TEST_RECORDING_EFFECT_HELPER") == "" {
		t.Skip("set LANTERN_TEST_RECORDING_EFFECT_HELPER to the built lantern-media-fs helper")
	}
	f := newPurgeTestFixture(t)
	id, ack := f.review(t)
	status, body := f.request("POST", "purge-previews/"+id+"/confirm", ownerToken, ack)
	out := cleanupObject(t, status, body, 200)
	op := out["operation"].(map[string]any)
	if op["state"] != "purged" || op["counts"].(map[string]any)["removed"] != float64(1) || op["note"] != "reviewed" {
		t.Fatal(body)
	}
	if _, err := os.Stat(f.published); !os.IsNotExist(err) {
		t.Fatal(err)
	}
	unreviewed := filepath.Join(filepath.Dir(f.published), writeAsset+".bin")
	if data, err := os.ReadFile(unreviewed); err != nil || len(data) != 1001 {
		t.Fatalf("unreviewed archive file changed: %d bytes, %v", len(data), err)
	}
	if count(t, f.fixture, "SELECT COUNT(*) FROM dvr_fragments") != 1 || count(t, f.fixture, "SELECT COUNT(*) FROM media_claims") != 0 {
		t.Fatal("references or ownership did not settle")
	}
	status, body = f.request("POST", "purge-previews/"+id+"/confirm", ownerToken, ack)
	if cleanupObject(t, status, body, 200)["replayed"] != true {
		t.Fatal(body)
	}
	box, err := recordingcleanup.LockArchive(f.env.Media.RecordingsRoot, "0123456789abcdef0123456789abcdef", true)
	if err != nil {
		t.Fatal(err)
	}
	defer box.Close()
	if _, err := box.OpenLayout(false); err != nil {
		t.Fatal(err)
	}
	journal, err := box.ReadJournal(op["id"].(string), recordingcleanup.PurgeFormat)
	if err != nil || journal.Receipts[f.hash] != "removed" {
		t.Fatalf("removal receipt missing: %v", err)
	}
}

func TestRecordingPurgeRefusesStaleReviewForeignPathsAndRevokedAuthority(t *testing.T) {
	for _, name := range []string{"stale state", "revoked administrator", "wrong archive owner", "outside archive root", "symlink", "hard link", "changed bytes"} {
		t.Run(name, func(t *testing.T) {
			f := newPurgeTestFixture(t)
			id, ack := f.review(t)
			root := f.env.Media.RecordingsRoot
			expected := 409
			switch name {
			case "stale state":
				storetest.Exec(t, f.raw, "UPDATE dvr_recording_media SET revision=revision+1 WHERE recording_id=?", writeRecording)
			case "revoked administrator":
				storetest.Exec(t, f.raw, "UPDATE accounts SET is_admin=0 WHERE id='home'")
				expected = 403
			case "wrong archive owner":
				if err := os.WriteFile(filepath.Join(root, ".owner"), []byte(`{"format":"lantern-recordings-v1","id":"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"}`+"\n"), 0o600); err != nil {
					t.Fatal(err)
				}
				expected = 503
			case "outside archive root":
				if err := os.Rename(root, root+"-original"); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(root+"-original", root); err != nil {
					t.Fatal(err)
				}
				expected = 503
			case "symlink", "hard link":
				if err := os.Remove(f.published); err != nil {
					t.Fatal(err)
				}
				link := os.Link
				if name == "symlink" {
					link = os.Symlink
				}
				if err := link(f.outside, f.published); err != nil {
					t.Fatal(err)
				}
				expected = 200
			case "changed bytes":
				if err := os.WriteFile(f.published, []byte("changed since review"), 0o600); err != nil {
					t.Fatal(err)
				}
				expected = 200
			}
			status, body := f.request("POST", "purge-previews/"+id+"/confirm", ownerToken, ack)
			if status != expected {
				t.Fatalf("expected %d, got %d: %s", expected, status, body)
			}
			if expected == 200 {
				op := cleanupObject(t, status, body, 200)["operation"].(map[string]any)
				if op["state"] != "unknown" {
					t.Fatal(body)
				}
			} else if count(t, f.fixture, "SELECT COUNT(*) FROM recording_purge_operations") != 0 {
				t.Fatal("refusal created a removal")
			}
			if _, err := os.Lstat(f.published); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestRecordingPurgeReconcilesAStagedItemThenReturnsIt(t *testing.T) {
	if os.Getenv("LANTERN_TEST_RECORDING_EFFECT_HELPER") == "" {
		t.Skip("set LANTERN_TEST_RECORDING_EFFECT_HELPER to the built lantern-media-fs helper")
	}
	f := newPurgeTestFixture(t)
	op, itemID := "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", "ffffffffffffffffffffffffffffffff"
	root := f.env.Media.RecordingsRoot
	box, err := recordingcleanup.LockArchive(root, "0123456789abcdef0123456789abcdef", true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := box.OpenLayout(true); err != nil {
		box.Close()
		t.Fatal(err)
	}
	evidence, err := box.InspectAsset(f.hash, nil)
	if err != nil || evidence.State != "ok" {
		box.Close()
		t.Fatalf("%+v %v", evidence, err)
	}
	item := recordingcleanup.JournalItem{Hash: f.hash, Owner: op, Item: itemID, Identity: evidence.Identity}
	if err := box.PrepareItem(item); err != nil {
		box.Close()
		t.Fatal(err)
	}
	j, err := box.CreateJournal(op, recordingcleanup.PurgeFormat, &recordingcleanup.PurgeBegin{Kind: "begin", Action: "purge", Recordings: []string{writeRecording}}, 10)
	if err != nil {
		box.Close()
		t.Fatal(err)
	}
	if err := j.Append(&recordingcleanup.PurgeIntent{Kind: "intent", Items: []recordingcleanup.PurgeItem{{JournalItem: item, Stage: "asset"}}}, 20); err != nil {
		j.Close()
		box.Close()
		t.Fatal(err)
	}
	if err := j.Close(); err != nil {
		box.Close()
		t.Fatal(err)
	}
	if err := os.Rename(f.published, filepath.Join(root, "lifecycle", "items", op, itemID, "main")); err != nil {
		box.Close()
		t.Fatal(err)
	}
	box.Close()

	id, ack := cleanupReview(t, f.request, "reconcile-previews", `{}`)
	status, body := f.request("POST", "reconcile-previews/"+id+"/confirm", ownerToken, ack)
	if cleanupObject(t, status, body, 200)["reconciled"] != float64(1) {
		t.Fatal(body)
	}
	status, body = f.request("GET", "operations/"+op, ownerToken, "")
	if cleanupObject(t, status, body, 200)["state"] != "partial" {
		t.Fatal(body)
	}
	id, ack = cleanupReview(t, f.request, "return-previews", fmt.Sprintf(`{"operationId":%q}`, op))
	status, body = f.request("POST", "return-previews/"+id+"/confirm", ownerToken, ack)
	value := cleanupObject(t, status, body, 200)["return"].(map[string]any)
	if value["state"] != "returned" || value["counts"].(map[string]any)["returned"] != float64(1) {
		t.Fatal(body)
	}
	if data, err := os.ReadFile(f.published); err != nil || string(data) != "purge fixture bytes" {
		t.Fatalf("expected original media, got %q: %v", data, err)
	}
	status, body = f.request("GET", "recordings/"+writeRecording, ownerToken, "")
	view := cleanupObject(t, status, body, 200)
	if view["state"] != "hidden" || view["operationId"] != f.hide {
		t.Fatal(body)
	}
	status, body = f.request("POST", "return-previews/"+id+"/confirm", ownerToken, ack)
	if cleanupObject(t, status, body, 200)["replayed"] != true {
		t.Fatal(body)
	}
}
