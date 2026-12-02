package routes

import (
	"math"
	"testing"
	"time"

	"lantern/internal/store/storetest"
)

func TestRecordingRetentionProposesAtStoredCutoff(t *testing.T) {
	tests := []struct {
		name     string
		days     float64
		offset   int64
		proposed int
	}{
		{"before cutoff", 14, -1, 1},
		{"at cutoff", 14, 0, 0},
		{"after cutoff", 14, 1, 0},
		{"half-millisecond older cutoff", 14 + 0.5/recordingRetentionDay, 0, 0},
		{"half-millisecond newer cutoff", 14 - 0.5/recordingRetentionDay, 0, 1},
		{"overflowing future cutoff", -1e308, 1, 1},
		{"infinite future cutoff", math.Inf(-1), 1, 1},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			f, services, lifecycle := cleanupFixture(t)
			req := func(method, path, token, body string) (int, string) {
				return f.send(method, "/api/"+recordingRetentionPath+"/"+path, token, body)
			}
			policy, ack := cleanupReview(t, lifecycle, "policy-previews", `{"action":"enable","expectedRevision":0}`)
			status, body := lifecycle("POST", "policy-previews/"+policy+"/confirm", ownerToken, ack)
			cleanupObject(t, status, body, 200)
			policy, ack = cleanupReview(t, req, "policy-previews", `{"action":"configure","expectedRevision":0,"basis":"completion","days":14,"mode":"propose","owners":["owner"]}`)
			status, body = req("POST", "policy-previews/"+policy+"/confirm", ownerToken, ack)
			cleanupObject(t, status, body, 200)
			storetest.Exec(t, f.raw, "UPDATE recording_retention_policy SET days=? WHERE id='recordings'", tt.days)
			storetest.Exec(t, f.raw, "INSERT INTO dvr_progress(profile_id,recording_id,position,duration,completed,updated_at) VALUES ('owner',?,100,100,1,?)", writeRecording, now-14*recordingRetentionDay+tt.offset)
			pass, err := services.cleanup.runRetentionPass(t.Context(), f.kernel)
			if err != nil {
				t.Fatal(err)
			}
			if proposed := count(t, f, "SELECT COUNT(*) FROM recording_retention_proposal_items"); proposed != tt.proposed || pass.Proposed != tt.proposed {
				t.Fatalf("proposal rows %d, pass proposed %d, want %d", proposed, pass.Proposed, tt.proposed)
			}
		})
	}
}

func TestRecordingRetentionUsesStoredCutoffsAndExactCompletion(t *testing.T) {
	for _, tt := range []struct {
		name       string
		days       any
		completion float64
		wantState  string
		wantHidden int
	}{
		{"fractional period", 14.5, 1, "available", 0},
		{"null period", nil, 1, "available", 0},
		{"zero period", 0, 1, "hidden", 1},
		{"fractional completion", 14, 1.5, "available", 0},
	} {
		t.Run(tt.name, func(t *testing.T) {
			checkRecordingRetentionStoredCutoff(t, tt.days, tt.completion, tt.wantState, tt.wantHidden)
		})
	}
}

func checkRecordingRetentionStoredCutoff(t *testing.T, days any, completion float64, wantState string, wantHidden int) {
	t.Helper()
	f, services, lifecycle := cleanupFixture(t)
	req := func(method, path, token, body string) (int, string) {
		return f.send(method, "/api/"+recordingRetentionPath+"/"+path, token, body)
	}
	policy, ack := cleanupReview(t, lifecycle, "policy-previews", `{"action":"enable","expectedRevision":0}`)
	status, body := lifecycle("POST", "policy-previews/"+policy+"/confirm", ownerToken, ack)
	cleanupObject(t, status, body, 200)
	policy, _ = cleanupReview(t, req, "policy-previews", `{"action":"configure","expectedRevision":0,"basis":"completion","days":14,"mode":"hide","owners":["owner"]}`)
	status, body = req("POST", "policy-previews/"+policy+"/confirm", ownerToken, `{"digest":"`+retentionPreviewDigest(t, f, policy)+`","acknowledge":true,"automaticHide":true}`)
	cleanupObject(t, status, body, 200)
	storetest.Exec(t, f.raw, "UPDATE recording_retention_policy SET days=? WHERE id='recordings'", days)
	completed := now - (14*recordingRetentionDay + recordingRetentionDay/4)
	storetest.Exec(t, f.raw, "INSERT INTO dvr_progress(profile_id,recording_id,position,duration,completed,updated_at) VALUES ('owner',?,100,100,?,?)", writeRecording, completion, completed)
	result, err := services.cleanup.runRetentionPass(t.Context(), f.kernel)
	if err != nil {
		t.Fatal(err)
	}
	status, body = lifecycle("GET", "recordings/"+writeRecording, ownerToken, "")
	recording := cleanupObject(t, status, body, 200)
	if recording["state"] != wantState || result.Hidden != wantHidden {
		t.Fatalf("stored days %v and completion %v: got state %v and %d automatic hides, want %s and %d", days, completion, recording["state"], result.Hidden, wantState, wantHidden)
	}
}

func retentionPreviewDigest(t *testing.T, f *fixture, policy string) string {
	t.Helper()
	var digest string
	if err := f.raw.QueryRow("SELECT digest FROM recording_retention_policy_previews WHERE id=?", policy).Scan(&digest); err != nil {
		t.Fatal(err)
	}
	return digest
}

func TestRetentionRejectsNullInPersistedOwners(t *testing.T) {
	f, _, _ := cleanupFixture(t)
	storetest.Exec(t, f.raw, `UPDATE recording_retention_policy SET owners='["owner",null]' WHERE id='recordings'`)
	status, body := f.send("GET", "/api/"+recordingRetentionPath+"/status", ownerToken, "")
	expect(t, status, body, 503, cleanupError("Recording retention settings are unreadable. Nothing was changed."))
}

func TestRetentionFreshInactivePolicyUsesIdlePolling(t *testing.T) {
	f, services, _ := cleanupFixture(t)
	delay, err := services.cleanup.checkRetentionDue(t.Context(), f.kernel)
	if err != nil || delay != time.Hour {
		t.Fatalf("a fresh inactive policy should use the idle poll interval, got %s: %v", delay, err)
	}
}
