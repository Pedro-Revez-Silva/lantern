package routes

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/recordingcleanup"
	"lantern/internal/store/storetest"
)

func TestRecordingOrphanReconciliationAdoptsOnlySettledEvidence(t *testing.T) {
	f, _, _ := cleanupFixture(t)
	migration, err := os.ReadFile("../store/migrations/004-first-use.sql")
	if err != nil {
		t.Fatal(err)
	}
	schema := string(migration)
	begin := strings.Index(schema, "CREATE TABLE IF NOT EXISTS recording_orphan_claims (")
	end := strings.Index(schema, "CREATE TABLE IF NOT EXISTS recording_orphan_purge_policy (")
	storetest.Exec(t, f.raw, schema[begin:end])
	storetest.Exec(t, f.raw, "INSERT INTO recording_orphan_policy(id,state,revision) VALUES ('recordings','off',0)")
	storetest.Exec(t, f.raw, "INSERT INTO settings VALUES ('recording_orphan_restored','1')")
	const identity = "0123456789abcdef0123456789abcdef"
	const operation, itemID = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", "ffffffffffffffffffffffffffffffff"
	root := f.env.Media.RecordingsRoot
	data := []byte("only the staged item")
	hash := media.ArchiveHash(data)
	published := filepath.Join(root, "assets", hash+".bin")
	if err := os.WriteFile(published, data, 0o600); err != nil {
		t.Fatal(err)
	}
	archive, err := recordingcleanup.LockArchive(root, identity, true)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(archive.Close)
	if _, err := archive.OpenLayout(true); err != nil {
		t.Fatal(err)
	}
	asset, err := archive.InspectAsset(hash, nil)
	if err != nil || asset.State != "ok" {
		t.Fatal(asset, err)
	}
	item := recordingcleanup.JournalItem{Hash: hash, Owner: operation, Item: itemID, Identity: asset.Identity}
	claim := recordingcleanup.ClaimIdentity{ID: strings.Repeat("3", 32), Owner: strings.Repeat("4", 32)}
	journal, err := archive.CreateJournal(operation, recordingcleanup.OrphanFormat,
		recordingcleanup.OrphanBegin{Kind: "begin", Action: "stage", Claim: claim, Items: []recordingcleanup.JournalItem{item}}, 10)
	if err != nil {
		t.Fatal(err)
	}
	if err := journal.Append(recordingcleanup.OrphanIntent{Kind: "intent", Hash: hash}, 11); err != nil {
		t.Fatal(err)
	}
	slot := filepath.Join(root, "lifecycle", "items", operation, itemID)
	if err := os.MkdirAll(slot, 0o700); err != nil {
		t.Fatal(err)
	}
	private := filepath.Join(slot, "main")
	if err := os.Rename(published, private); err != nil {
		t.Fatal(err)
	}
	if err := journal.Append(recordingcleanup.OrphanReceipt{Kind: "receipt", Hash: hash, Result: "staged"}, 12); err != nil {
		t.Fatal(err)
	}
	if err := journal.Close(); err != nil {
		t.Fatal(err)
	}
	binding, err := archive.OrphanBinding()
	if err != nil {
		t.Fatal(err)
	}
	archive.Close()
	plan := recordingcleanup.OrphanOwnerPlan{Archive: identity, Operation: operation, Action: "stage", Items: []recordingcleanup.JournalItem{item}}
	foreign := recordingcleanup.ClaimIdentity{ID: strings.Repeat("5", 32), Owner: strings.Repeat("6", 32)}
	for _, owner := range []recordingcleanup.ClaimIdentity{claim, foreign} {
		at := now - 60_000
		storetest.Exec(t, f.raw, "INSERT INTO media_claims VALUES (?,?,'lifecycle',?,?)", owner.ID, owner.Owner, at+30000, at)
		storetest.Exec(t, f.raw, "INSERT INTO media_claim_resources VALUES (?,0,'asset',?,?,?,?)",
			owner.ID, hash, api.ArchiveScopeID, asset.Identity.Device, asset.Identity.Inode)
		encode := func(value any) string {
			serialized, err := jsjson.Marshal(value)
			if err != nil {
				t.Fatal(err)
			}
			return string(serialized)
		}
		storetest.Exec(t, f.raw, "INSERT INTO recording_orphan_claims VALUES (?,?,?,?,?,?,?,?)",
			owner.ID, owner.Owner, identity, operation, encode(binding), encode(plan), encode(orphanClaimResources(plan.Items)), at)
	}
	sentinelPath := filepath.Join(root, "assets", writeAsset+".bin")
	sentinel, err := os.ReadFile(sentinelPath)
	if err != nil {
		t.Fatal(err)
	}
	journalPath := filepath.Join(root, "lifecycle", "journal", operation+".jsonl")
	journalData, err := os.ReadFile(journalPath)
	if err != nil {
		t.Fatal(err)
	}
	orphan := func(method, path, token, body string) (int, string) {
		return f.send(method, "/api/manage/recording-orphans/"+path, token, body)
	}
	review, consent := cleanupReview(t, orphan, "reconcile-previews", `{"note":"observe, never retry"}`)
	status, body := orphan("POST", "reconcile-previews/"+review+"/confirm", ownerToken, consent)
	receipt := cleanupObject(t, status, body, 200)
	if receipt["reconciled"] != float64(1) || receipt["replayed"] != false {
		t.Fatal(body)
	}
	var known, other int
	err = f.raw.QueryRow("SELECT (SELECT COUNT(*) FROM media_claims WHERE id=?),(SELECT COUNT(*) FROM media_claims WHERE id=?)",
		claim.ID, foreign.ID).Scan(&known, &other)
	if err != nil || known != 0 || other != 1 {
		t.Fatal("foreign owner evidence was cleared or the exact expired owner remained", known, other, err)
	}
	status, body = orphan("GET", "operations/"+operation, ownerToken, "")
	view := cleanupObject(t, status, body, 200)
	if view["state"] != "complete" || view["adopted"] != true {
		t.Fatal(body)
	}
	status, body = orphan("POST", "reconcile-previews/"+review+"/confirm", ownerToken, consent)
	if cleanupObject(t, status, body, 200)["replayed"] != true {
		t.Fatal(body)
	}
	for path, wanted := range map[string][]byte{private: data, sentinelPath: sentinel, journalPath: journalData} {
		current, err := os.ReadFile(path)
		if err != nil || string(current) != string(wanted) {
			t.Fatalf("%s changed: %q, %v", path, current, err)
		}
	}
}
