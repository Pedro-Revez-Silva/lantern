package routes

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lantern/internal/api"
	"lantern/internal/store/storetest"
)

func cleanupFixture(t *testing.T) (*fixture, *Services, func(string, string, string, string) (int, string)) {
	t.Helper()
	return cleanupFixtureFrom(t, recordingFixture(t))
}

func cleanupFixtureFrom(t *testing.T, f *fixture) (*fixture, *Services, func(string, string, string, string) (int, string)) {
	t.Helper()
	storetest.Exec(t, f.raw, "UPDATE accounts SET age_limit=NULL WHERE id='home'")
	schema, err := os.ReadFile("../store/migrations/004-first-use.sql")
	if err != nil {
		t.Fatal(err)
	}
	section := string(schema)
	begin := strings.Index(section, "CREATE TABLE IF NOT EXISTS recording_lifecycle_policy (")
	end := strings.Index(section, "CREATE TABLE IF NOT EXISTS recording_purge_policy (")
	storetest.Exec(t, f.raw, section[begin:end])
	storetest.Exec(t, f.raw, "INSERT INTO recording_lifecycle_policy(id,state,revision) VALUES ('recordings','off',0)")
	storetest.Exec(t, f.raw, "INSERT INTO recording_retention_policy(id,state,revision) VALUES ('recordings','off',0)")
	storetest.Exec(t, f.raw, "INSERT INTO recording_retention_worker(id) VALUES ('recordings')")
	storetest.Exec(t, f.raw, "CREATE TABLE recording_purge_progress (operation_id TEXT,state TEXT)")
	storetest.Exec(t, f.raw, "CREATE TABLE recording_purge_return_progress (return_id TEXT,state TEXT)")
	storetest.Exec(t, f.raw, "CREATE TABLE recording_purge_claims (claim_id TEXT,owner TEXT,operation_id TEXT,at INTEGER)")
	services := NewServices(f.env)
	router, disabled, err := api.NewRouter(t.Context(), f.kernel, services.Routes(f.env), api.Selection{Groups: []string{RecordingCleanupGroup, "recordings"}})
	if err != nil || len(disabled) != 0 {
		t.Fatal(err, disabled)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handler, ok := router.Claim(r)
		if !ok {
			w.WriteHeader(http.StatusTeapot)
			return
		}
		handler.ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)
	f.server = server
	return f, services, func(method, path, token, body string) (int, string) {
		return f.send(method, "/api/"+recordingLifecyclePath+"/"+path, token, body)
	}
}

func cleanupError(message string) string {
	body, _ := json.Marshal(map[string]string{"error": message})
	return string(body)
}

func cleanupObject(t *testing.T, status int, body string, expected int) map[string]any {
	t.Helper()
	if status != expected {
		t.Fatalf("HTTP %d: %s", status, body)
	}
	var obj map[string]any
	if err := json.Unmarshal([]byte(body), &obj); err != nil {
		t.Fatal(err, body)
	}
	return obj
}

func cleanupReview(t *testing.T, request func(string, string, string, string) (int, string), endpoint, input string) (string, string) {
	t.Helper()
	status, body := request("POST", endpoint, ownerToken, input)
	obj := cleanupObject(t, status, body, 201)
	return obj["id"].(string), fmt.Sprintf(`{"digest":%q,"acknowledge":true}`, obj["digest"])
}

func TestRecordingLifecyclePolicyHideRecoveryAndReplay(t *testing.T) {
	f, _, req := cleanupFixture(t)
	status, body := req("GET", "status", ownerToken, "")
	obj := cleanupObject(t, status, body, 200)
	if policy := obj["policy"].(map[string]any); policy["state"] != "off" || policy["revision"] != float64(0) || policy["strictAdmission"] != false {
		t.Fatal(body)
	}
	status, body = req("POST", "policy-previews", memberToken, "not json")
	expect(t, status, body, 403, cleanupError(recordingCleanupRefusal))
	status, body = req("POST", "policy-previews", ownerToken, "\xef\xbb\xbf{}")
	expect(t, status, body, 400, cleanupError(recordingCleanupFields))
	status, body = req("GET", "status?recording=anything", ownerToken, "")
	expect(t, status, body, 400, cleanupError("Recording media requests take no query parameters."))
	id, confirm := cleanupReview(t, req, "policy-previews", `{"action":"enable","expectedRevision":0}`)
	status, body = req("POST", "policy-previews/"+id+"/confirm", ownerToken, confirm)
	obj = cleanupObject(t, status, body, 200)
	if policy := obj["policy"].(map[string]any); policy["state"] != "active" || policy["revision"] != float64(1) || policy["strictAdmission"] != true {
		t.Fatal(body)
	}
	status, body = req("POST", "policy-previews/"+id+"/confirm", ownerToken, confirm)
	if cleanupObject(t, status, body, 200)["replayed"] != true {
		t.Fatal(body)
	}

	media := filepath.Join(f.env.Media.RecordingsRoot, "assets", writeAsset+".bin")
	original, err := os.ReadFile(media)
	if err != nil {
		t.Fatal(err)
	}
	hidePath := "hide-previews"
	hideInput := fmt.Sprintf(`{"items":[{"id":%q,"revision":0}],"note":"  saved for later   "}`, writeRecording)
	hideID, hideConfirm := cleanupReview(t, req, hidePath, hideInput)
	storetest.Exec(t, f.raw, "UPDATE dvr_recordings SET title='Changed' WHERE id=?", writeRecording)
	status, body = req("POST", hidePath+"/"+hideID+"/confirm", ownerToken, hideConfirm)
	expect(t, status, body, 409, cleanupError("This recording, its protection or its storage changed. Review again."))
	if count(t, f, "SELECT COUNT(*) FROM dvr_recording_media") != 0 {
		t.Fatal("stale review mutated the availability")
	}

	hideID, hideConfirm = cleanupReview(t, req, hidePath, hideInput)
	status, body = req("POST", hidePath+"/"+hideID+"/confirm", ownerToken, hideConfirm)
	obj = cleanupObject(t, status, body, 200)
	op := obj["operation"].(map[string]any)
	hideOperation := op["id"].(string)
	if op["note"] != "saved for later" || op["items"].([]any)[0].(map[string]any)["current"] != "hidden" || obj["replayed"] != false {
		t.Fatal(body)
	}
	if count(t, f, "SELECT COUNT(*) FROM media_claims") != 0 || count(t, f, "SELECT COUNT(*) FROM recording_lifecycle_metadata_claims") != 1 {
		t.Fatal("metadata claim and evidence did not settle")
	}

	recoveryPath := "recovery-previews"
	restoreInput := fmt.Sprintf(`{"items":[{"id":%q,"revision":1}],"operationId":%q}`, writeRecording, hideOperation)
	recoveryID, recoveryConfirm := cleanupReview(t, req, recoveryPath, restoreInput)
	status, body = req("POST", recoveryPath+"/"+recoveryID+"/confirm", ownerToken, recoveryConfirm)
	obj = cleanupObject(t, status, body, 200)
	op = obj["operation"].(map[string]any)
	if op["items"].([]any)[0].(map[string]any)["current"] != "available" || obj["replayed"] != false {
		t.Fatal(body)
	}
	status, body = req("POST", hidePath+"/"+hideID+"/confirm", ownerToken, hideConfirm)
	obj = cleanupObject(t, status, body, 200)
	if obj["replayed"] != true || obj["operation"].(map[string]any)["superseded"] != true {
		t.Fatal(body)
	}
	content, err := os.ReadFile(media)
	if err != nil || !bytes.Equal(content, original) || count(t, f, "SELECT COUNT(*) FROM dvr_fragments") != 1 {
		t.Fatalf("metadata action changed recording media: %v", err)
	}
}

func TestRecordingLifecycleBlockedByClaimAndLostAdministrator(t *testing.T) {
	f, _, req := cleanupFixture(t)
	policy, confirm := cleanupReview(t, req, "policy-previews", `{"action":"enable","expectedRevision":0}`)
	status, body := req("POST", "policy-previews/"+policy+"/confirm", ownerToken, confirm)
	_ = cleanupObject(t, status, body, 200)
	path := "recordings/" + writeRecording
	storetest.Exec(t, f.raw, "INSERT INTO media_claims VALUES ('foreign','owner','playback',0,0)")
	storetest.Exec(t, f.raw, "INSERT INTO media_claim_resources VALUES ('foreign',0,'recording',?,'archive:recordings',NULL,NULL)", writeRecording)
	status, body = req("GET", path, ownerToken, "")
	if obj := cleanupObject(t, status, body, 200); obj["canHide"] != false || !strings.Contains(body, `"in-use"`) {
		t.Fatal(body)
	}
	status, body = req("POST", "hide-previews", ownerToken, fmt.Sprintf(`{"items":[{"id":%q,"revision":0}]}`, writeRecording))
	expect(t, status, body, 409, cleanupError("This media cannot be hidden now. A player, capture, trim or unresolved media owner is using this recording. Nothing was changed."))
	storetest.Exec(t, f.raw, "DELETE FROM media_claims WHERE id='foreign'")
	storetest.Exec(t, f.raw, "UPDATE accounts SET is_admin=0 WHERE id='home'")
	status, body = req("GET", "status", ownerToken, "")
	expect(t, status, body, 403, cleanupError(recordingCleanupRefusal))
	storetest.Exec(t, f.raw, "UPDATE accounts SET is_admin=1 WHERE id='home'")
	status, body = req("GET", "status", ownerToken, "")
	result := cleanupObject(t, status, body, 200)["policy"].(map[string]any)
	if result["state"] != "paused" || result["reason"] != "administrator-changed" || result["revision"] != float64(2) {
		t.Fatal(body)
	}
}
