package routes

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/recordingcleanup"
	"lantern/internal/store/storetest"
)

const orphanPurgeFixtureArchive = "0123456789abcdef0123456789abcdef"
const orphanPurgeFixtureStage = "cccccccccccccccccccccccccccccccc"
const orphanPurgeFixtureItem = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

type orphanPurgeFixture struct {
	*fixture
	request   func(string, string, string, string) (int, string)
	item      recordingcleanup.JournalItem
	private   string
	published string
	sentinel  string
}

func newOrphanPurgeFixture(t *testing.T) *orphanPurgeFixture {
	t.Helper()
	return orphanPurgeFixtureWithStageAge(t, 7*24*time.Hour)
}

func orphanPurgeFixtureWithStageAge(t *testing.T, age time.Duration) *orphanPurgeFixture {
	t.Helper()
	clock := time.Now().Add(8 * 24 * time.Hour)
	f, services, _ := cleanupFixtureFrom(t, recordingFixtureWithClock(t, func() time.Time { return clock }))
	storetest.Exec(t, f.raw, "UPDATE devices SET expires_at=?", clock.Add(time.Hour).UnixMilli())
	storetest.Exec(t, f.raw, "UPDATE account_sessions SET expires_at=?,last_seen_at=?", clock.Add(time.Hour).UnixMilli(), clock.UnixMilli())
	data, err := os.ReadFile("../store/migrations/004-first-use.sql")
	if err != nil {
		t.Fatal(err)
	}
	for _, table := range []string{"recording_purge_progress", "recording_purge_return_progress", "recording_purge_claims"} {
		storetest.Exec(t, f.raw, "DROP TABLE "+table)
	}
	schema := string(data)
	begin := strings.Index(schema, "CREATE TABLE IF NOT EXISTS recording_purge_policy (")
	end := strings.Index(schema[begin:], "CREATE INDEX IF NOT EXISTS native_library_scan_file_path") + begin
	if end <= begin {
		t.Fatal("reviewed cleanup schema not found")
	}
	storetest.Exec(t, f.raw, schema[begin:end])
	storetest.Exec(t, f.raw, "CREATE INDEX IF NOT EXISTS recording_orphan_purge_asset_hash ON recording_purge_assets(hash,operation_id)")
	storetest.Exec(t, f.raw, "INSERT INTO recording_orphan_policy(id,state,revision) VALUES ('recordings','off',0)")
	storetest.Exec(t, f.raw, "INSERT INTO recording_orphan_purge_policy(id,state,revision,window_days) VALUES ('recordings','off',0,7)")
	storetest.Exec(t, f.raw, "UPDATE recording_lifecycle_policy SET state='active',revision=1,profile_id='owner',account_id='home' WHERE id='recordings'")
	storage, err := cleanupDigest([]string{f.env.Media.RecordingsRoot, orphanPurgeFixtureArchive})
	if err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, f.raw, "UPDATE recording_orphan_policy SET state='active',revision=1,profile_id='owner',account_id='home',storage=? WHERE id='recordings'", storage)
	services.cleanup.purgeHelper = os.Getenv("LANTERN_TEST_RECORDING_EFFECT_HELPER")
	if err := services.StartRecordingCleanup(t.Context(), f.kernel); err != nil {
		t.Fatal(err)
	}
	root := f.env.Media.RecordingsRoot
	contents := []byte("private orphan recording")
	hash := media.ArchiveHash(contents)
	published := filepath.Join(root, "assets", hash+".bin")
	if err := os.WriteFile(published, contents, 0o600); err != nil {
		t.Fatal(err)
	}
	box, err := recordingcleanup.LockArchive(root, orphanPurgeFixtureArchive, true)
	if err != nil {
		t.Fatal(err)
	}
	defer box.Close()
	if _, err := box.OpenLayout(true); err != nil {
		t.Fatal(err)
	}
	evidence, err := box.InspectAsset(hash, nil)
	if err != nil || evidence.State != "ok" {
		t.Fatal(evidence, err)
	}
	item := recordingcleanup.JournalItem{Hash: hash, Owner: orphanPurgeFixtureStage, Item: orphanPurgeFixtureItem, Identity: evidence.Identity}
	if err := box.PrepareItem(item); err != nil {
		t.Fatal(err)
	}
	private := filepath.Join(root, "lifecycle", "items", item.Owner, item.Item, "main")
	if err := os.Rename(published, private); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(published, contents, 0o600); err != nil {
		t.Fatal(err)
	}
	stagedAt := clock.Add(-age).UnixMilli()
	beginRecord := &recordingcleanup.OrphanBegin{Kind: "begin", Action: "stage",
		Claim: recordingcleanup.ClaimIdentity{ID: strings.Repeat("3", 32), Owner: strings.Repeat("4", 32)}, Items: []recordingcleanup.JournalItem{item}}
	journal, err := box.CreateJournal(item.Owner, recordingcleanup.OrphanFormat, beginRecord, stagedAt)
	if err != nil {
		t.Fatal(err)
	}
	if err := journal.Append(&recordingcleanup.OrphanIntent{Kind: "intent", Hash: hash}, stagedAt); err != nil {
		t.Fatal(err)
	}
	if err := journal.Append(&recordingcleanup.OrphanReceipt{Kind: "receipt", Hash: hash, Result: "staged"}, stagedAt); err != nil {
		t.Fatal(err)
	}
	if err := journal.Close(); err != nil {
		t.Fatal(err)
	}
	identity, err := jsjson.Marshal(evidence.Identity)
	if err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, f.raw, "INSERT INTO recording_orphan_operations VALUES (?,'stage',0,'stage-review',NULL,'owner','home','fixture staging',?)", item.Owner, stagedAt)
	storetest.Exec(t, f.raw, "INSERT INTO recording_orphan_progress VALUES (?,'complete',1,?)", item.Owner, stagedAt)
	storetest.Exec(t, f.raw, "INSERT INTO recording_orphan_operation_items VALUES (?,0,?,?,?,?,?)", item.Owner, item.Hash, item.Owner, item.Item, string(identity), evidence.Bytes)
	storetest.Exec(t, f.raw, "INSERT INTO recording_orphan_outcomes VALUES (?,?,'staged','both',?)", item.Owner, item.Hash, stagedAt)
	sentinel := filepath.Join(filepath.Dir(root), "outside")
	if err := os.WriteFile(sentinel, []byte("unreviewed"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		f, err := os.ReadFile(sentinel)
		if string(f) != "unreviewed" || err != nil {
			t.Errorf("outside archive changed: %q, %v", f, err)
		}
		f, err = os.ReadFile(published)
		if string(f) != string(contents) || err != nil {
			t.Errorf("published copy changed: %q, %v", f, err)
		}
	})
	request := func(method, path, token, body string) (int, string) {
		return f.send(method, "/api/"+orphanPurgePath+"/"+path, token, body)
	}
	id, ack := cleanupReview(t, request, "policy-previews", `{"action":"enable","expectedRevision":0,"windowDays":1}`)
	status, body := request("POST", "policy-previews/"+id+"/confirm", ownerToken, ack)
	cleanupObject(t, status, body, 200)
	return &orphanPurgeFixture{f, request, item, private, published, sentinel}
}

func (f *orphanPurgeFixture) input() string {
	return fmt.Sprintf(`{"operationId":%q,"hashes":[%q]}`, f.item.Owner, f.item.Hash)
}

func TestRecordingOrphanPurgeDeletesOnlyThePrivateReviewedInode(t *testing.T) {
	if os.Getenv("LANTERN_TEST_RECORDING_EFFECT_HELPER") == "" {
		t.Skip("set LANTERN_TEST_RECORDING_EFFECT_HELPER to the built lantern-media-fs helper")
	}
	f := newOrphanPurgeFixture(t)
	id, ack := cleanupReview(t, f.request, "purge-previews", f.input())
	status, body := f.request("POST", "purge-previews/"+id+"/confirm", ownerToken, ack)
	out := cleanupObject(t, status, body, 200)["operation"].(map[string]any)
	if out["state"] != "complete" || out["counts"].(map[string]any)["removed"] != float64(1) {
		t.Fatal(body)
	}
	if _, err := os.Stat(f.private); !os.IsNotExist(err) {
		t.Fatalf("private file was retained: %v", err)
	}
	if count(t, f.fixture, "SELECT COUNT(*) FROM recording_orphan_outcomes WHERE location='missing'") != 1 ||
		count(t, f.fixture, "SELECT COUNT(*) FROM media_claims") != 0 {
		t.Fatal("private location or claim did not settle")
	}
	status, body = f.request("POST", "purge-previews/"+id+"/confirm", ownerToken, ack)
	if cleanupObject(t, status, body, 200)["replayed"] != true {
		t.Fatal(body)
	}
}

func TestRecordingOrphanPurgeRefusesAChangedPrivateSlotOrProtection(t *testing.T) {
	for _, name := range []string{"hard link", "symlink", "changed content", "protected reference", "revoked administrator"} {
		t.Run(name, func(t *testing.T) {
			f := newOrphanPurgeFixture(t)
			id, ack := cleanupReview(t, f.request, "purge-previews", f.input())
			want := 409
			switch name {
			case "hard link", "symlink":
				if err := os.Remove(f.private); err != nil {
					t.Fatal(err)
				}
				link := os.Link
				if name == "symlink" {
					link = os.Symlink
				}
				if err := link(f.sentinel, f.private); err != nil {
					t.Fatal(err)
				}
			case "changed content":
				if err := os.WriteFile(f.private, []byte("different file"), 0o600); err != nil {
					t.Fatal(err)
				}
			case "protected reference":
				storetest.Exec(t, f.raw, "UPDATE dvr_fragments SET key_asset=? WHERE id='f1'", f.item.Hash)
				storetest.Exec(t, f.raw, "INSERT INTO dvr_recording_media VALUES (?,'purged','older-operation',1,1)", writeRecording)
			case "revoked administrator":
				storetest.Exec(t, f.raw, "UPDATE accounts SET is_admin=0 WHERE id='home'")
				want = 403
			}
			status, body := f.request("POST", "purge-previews/"+id+"/confirm", ownerToken, ack)
			if status != want {
				t.Fatalf("expected %d, got %d: %s", want, status, body)
			}
			if _, err := os.Lstat(f.private); err != nil {
				t.Fatal(err)
			}
			if count(t, f.fixture, "SELECT COUNT(*) FROM recording_orphan_purge_operations") != 0 {
				t.Fatal("refusal created a removal")
			}
		})
	}
}

func TestRecordingOrphanStageAndRecoveryKeepTheReviewedInode(t *testing.T) {
	if os.Getenv("LANTERN_TEST_RECORDING_EFFECT_HELPER") == "" {
		t.Skip("set LANTERN_TEST_RECORDING_EFFECT_HELPER to the built lantern-media-fs helper")
	}
	f := newOrphanPurgeFixture(t)
	request := func(method, path, token, body string) (int, string) {
		return f.send(method, "/api/manage/recording-orphans/"+path, token, body)
	}
	data := []byte("stage and return me")
	hash := media.ArchiveHash(data)
	name := filepath.Join(f.env.Media.RecordingsRoot, "assets", hash+".bin")
	if err := os.WriteFile(name, data, 0o600); err != nil {
		t.Fatal(err)
	}
	original, err := os.Stat(name)
	if err != nil {
		t.Fatal(err)
	}
	id, ack := cleanupReview(t, request, "stage-previews", fmt.Sprintf(`{"hashes":[%q]}`, hash))
	status, body := request("POST", "stage-previews/"+id+"/confirm", ownerToken, ack)
	staged := cleanupObject(t, status, body, 200)["operation"].(map[string]any)
	if staged["state"] != "complete" || staged["canRecover"] != true || staged["counts"].(map[string]any)["staged"] != float64(1) {
		t.Fatal(body)
	}
	if _, err := os.Lstat(name); !os.IsNotExist(err) {
		t.Fatalf("published file did not move: %v", err)
	}
	status, body = request("POST", "stage-previews/"+id+"/confirm", ownerToken, ack)
	if cleanupObject(t, status, body, 200)["replayed"] != true {
		t.Fatal(body)
	}
	id, ack = cleanupReview(t, request, "recovery-previews", fmt.Sprintf(`{"operationId":%q}`, staged["id"]))
	status, body = request("POST", "recovery-previews/"+id+"/confirm", ownerToken, ack)
	returned := cleanupObject(t, status, body, 200)["operation"].(map[string]any)
	if returned["state"] != "complete" || returned["counts"].(map[string]any)["returned"] != float64(1) {
		t.Fatal(body)
	}
	current, err := os.Stat(name)
	if err != nil || !os.SameFile(original, current) {
		t.Fatalf("original inode was not returned: %v", err)
	}
	if current, err := os.ReadFile(name); err != nil || string(current) != string(data) {
		t.Fatalf("returned an unexpected file: %q, %v", current, err)
	}
	status, body = request("POST", "recovery-previews/"+id+"/confirm", ownerToken, ack)
	if cleanupObject(t, status, body, 200)["replayed"] != true {
		t.Fatal(body)
	}
}
