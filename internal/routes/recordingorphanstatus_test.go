package routes

import (
	"fmt"
	"os"
	"strings"
	"testing"

	"lantern/internal/store/storetest"
)

func TestRecordingOrphanStatusAndOperationsExposeReconciliationAndPause(t *testing.T) {
	f, _, _ := cleanupFixture(t)
	migration, err := os.ReadFile("../store/migrations/004-first-use.sql")
	if err != nil {
		t.Fatal(err)
	}
	schema := string(migration)
	begin := strings.Index(schema, "CREATE TABLE IF NOT EXISTS recording_orphan_claims (")
	end := strings.Index(schema, "CREATE TABLE IF NOT EXISTS recording_orphan_purge_policy (")
	storetest.Exec(t, f.raw, schema[begin:end])
	storetest.Exec(t, f.raw, "INSERT INTO recording_orphan_policy(id,state,revision,profile_id,account_id) VALUES ('recordings','active',2,'disabled','home')")
	stage, recovery := strings.Repeat("3", 32), strings.Repeat("4", 32)
	storetest.Exec(t, f.raw, `INSERT INTO recording_orphan_operations VALUES
		(?,'stage',0,'stage-review',NULL,'owner','home','fixture',10),
		(?,'recover',1,'return-review',?,'owner','home','older',20)`, stage, recovery, stage)
	storetest.Exec(t, f.raw, "INSERT INTO recording_orphan_progress VALUES (?,'complete',1,10),(?,'running',1,20)", stage, recovery)
	storetest.Exec(t, f.raw, "INSERT INTO recording_orphan_operation_items VALUES (?,0,?,?,?,'{}',4096)", stage, writeAsset, stage, recovery)
	storetest.Exec(t, f.raw, "INSERT INTO recording_orphan_outcomes VALUES (?,?,'staged','private',10)", stage, writeAsset)
	storetest.Exec(t, f.raw, "INSERT INTO settings VALUES ('recording_orphan_restored','1')")
	base := "/api/manage/recording-orphans/"
	status, body := f.send("GET", base+"status?invalid=x", memberToken, "")
	expect(t, status, body, 403, cleanupError(recordingCleanupRefusal))
	if count(t, f, "SELECT COUNT(*) FROM recording_orphan_policy_events WHERE reason='administrator-changed' AND action='paused'") != 1 {
		t.Fatal("administrator loss did not persist a policy pause")
	}
	status, body = f.send("GET", base+"status", ownerToken, "")
	dto := cleanupObject(t, status, body, 200)
	policy := dto["policy"].(map[string]any)
	archive := dto["reconcile"].(map[string]any)
	if policy["state"] != "paused" || policy["revision"] != float64(3) || archive["required"] != true ||
		len(archive["reasons"].([]any)) != 2 || dto["lifecycleActive"] != false {
		t.Fatal(body)
	}
	status, body = f.send("GET", base+"operations/"+stage, ownerToken, "")
	op := cleanupObject(t, status, body, 200)
	if op["canRecover"] != false || op["counts"].(map[string]any)["privateBytes"] != float64(4096) {
		t.Fatal(body)
	}
	status, body = f.send("GET", base+"operations", ownerToken, "")
	list := cleanupObject(t, status, body, 200)["operations"].([]any)
	if len(list) != 2 || list[0].(map[string]any)["id"] != recovery {
		t.Fatal(body)
	}
	storetest.Exec(t, f.raw, "DELETE FROM settings WHERE key='recording_orphan_restored'")
	storetest.Exec(t, f.raw, "UPDATE recording_orphan_progress SET state='not-moved' WHERE operation_id=?", recovery)
	status, body = f.send("GET", base+"operations/"+stage, ownerToken, "")
	op = cleanupObject(t, status, body, 200)
	if op["canRecover"] != true || op["items"].([]any)[0].(map[string]any)["recoverable"] != true {
		t.Fatal(body)
	}
	status, body = f.send("GET", base+"operations/"+strings.Repeat("f", 32), ownerToken, "")
	expect(t, status, body, 404, cleanupError("This operation is unavailable."))
}

func TestRecordingOrphanPolicyBindsLifecycleRevisionAndConfirmation(t *testing.T) {
	f, _, lifecycle := cleanupFixture(t)
	migration, err := os.ReadFile("../store/migrations/004-first-use.sql")
	if err != nil {
		t.Fatal(err)
	}
	schema := string(migration)
	begin := strings.Index(schema, "CREATE TABLE IF NOT EXISTS recording_orphan_claims (")
	end := strings.Index(schema, "CREATE TABLE IF NOT EXISTS recording_orphan_purge_policy (")
	storetest.Exec(t, f.raw, schema[begin:end])
	storetest.Exec(t, f.raw, "INSERT INTO recording_orphan_policy(id,state,revision) VALUES ('recordings','off',0)")
	orphan := func(method, path, token, body string) (int, string) {
		return f.send(method, "/api/manage/recording-orphans/"+path, token, body)
	}
	const input = `{"action":"enable","expectedRevision":0}`
	status, body := orphan("POST", "policy-previews", ownerToken, input)
	expect(t, status, body, 409, cleanupError("Orphan staging cannot be turned on. Recording media actions (hide and recovery) must be on first. Nothing was changed."))
	lifecycleID, consent := cleanupReview(t, lifecycle, "policy-previews", input)
	status, body = lifecycle("POST", "policy-previews/"+lifecycleID+"/confirm", ownerToken, consent)
	cleanupObject(t, status, body, 200)
	orphanID, consent := cleanupReview(t, orphan, "policy-previews", input)
	status, body = orphan("POST", "policy-previews/"+orphanID+"/confirm", ownerToken,
		fmt.Sprintf(`{"digest":%q,"acknowledge":true}`, strings.Repeat("0", 64)))
	expect(t, status, body, 409, cleanupError("This settings review changed. Review again."))
	status, body = orphan("POST", "policy-previews/"+orphanID+"/confirm", ownerToken, consent)
	receipt := cleanupObject(t, status, body, 200)
	if receipt["appliedRevision"] != float64(1) || receipt["policy"].(map[string]any)["state"] != "active" {
		t.Fatal(body)
	}
	disableID, disable := cleanupReview(t, orphan, "policy-previews", `{"action":"disable","expectedRevision":1}`)
	status, body = orphan("POST", "policy-previews/"+disableID+"/confirm", ownerToken, disable)
	cleanupObject(t, status, body, 200)
	status, body = orphan("POST", "policy-previews/"+orphanID+"/confirm", ownerToken, consent)
	receipt = cleanupObject(t, status, body, 200)
	if receipt["replayed"] != true || receipt["superseded"] != true || receipt["policy"].(map[string]any)["state"] != "off" {
		t.Fatal(body)
	}
}
