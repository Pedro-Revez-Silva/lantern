package routes

import (
	"fmt"
	"math"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"lantern/internal/recordingcleanup"
	"lantern/internal/store/storetest"
)

func TestRetentionWaitsForObservedArchiveAhead(t *testing.T) {
	f := newPurgeTestFixture(t)
	req := func(method, path, token, body string) (int, string) {
		return f.send(method, "/api/"+recordingRetentionPath+"/"+path, token, body)
	}
	policy, ack := cleanupReview(t, req, "policy-previews", `{"action":"configure","expectedRevision":0,"basis":"completion","days":14,"mode":"hide","owners":["owner"]}`)
	ack = strings.TrimSuffix(ack, "}") + `,"automaticHide":true}`
	status, body := req("POST", "policy-previews/"+policy+"/confirm", ownerToken, ack)
	cleanupObject(t, status, body, 200)
	second := "22222222222222222222222222222222"
	storetest.Exec(t, f.raw, "INSERT INTO dvr_recordings (id,profile_id,channel_id,title,starts_at,ends_at,age_rating,source_key,state,master,created_at,updated_at) VALUES (?,'owner','ch','Other',2,3,10,'other','complete','#EXTM3U',2,3)", second)
	storetest.Exec(t, f.raw, "INSERT INTO dvr_tracks (id,recording_id,track_index,kind,attributes) VALUES ('t2',?,0,'video','{}')", second)
	storetest.Exec(t, f.raw, "INSERT INTO dvr_fragments (id,track_id,run_id,source_key,asset,duration,created_at) VALUES ('f2','t2','run','s',?,6,2)", writeAsset)
	storetest.Exec(t, f.raw, "INSERT INTO dvr_progress(profile_id,recording_id,position,duration,completed,updated_at) VALUES ('owner',?,100,100,1,?)", second, now-30*recordingRetentionDay)
	op := "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
	withReviewArchive(t, f, func(box *recordingcleanup.Archive) {
		writeReviewJournal(t, box, op, recordingcleanup.PurgeFormat, &recordingcleanup.PurgeBegin{Kind: "begin", Action: "purge", Recordings: []string{writeRecording}})
	})
	status, body = f.request("POST", "purge-previews", ownerToken, fmt.Sprintf(`{"items":[{"id":%q,"revision":1,"operationId":%q}]}`, writeRecording, f.hide))
	expect(t, status, body, 409, cleanupError("This media cannot be permanently removed now. The recording archive must be reconciled first. Nothing was changed."))
	status, body = f.request("GET", "status", ownerToken, "")
	if reconcile := cleanupObject(t, status, body, 200)["reconcile"].(map[string]any); reconcile["required"] != true {
		t.Fatalf("purge did not notice the archive was ahead: %v", reconcile)
	}
	run, err := f.services.cleanup.runRetentionPass(t.Context(), f.kernel)
	status, body = f.send("GET", "/api/"+recordingLifecyclePath+"/recordings/"+second, ownerToken, "")
	recording := cleanupObject(t, status, body, 200)
	if err != nil || run.Outcome != "waiting" || run.Examined != 0 || recording["state"] != "available" {
		t.Fatalf("retention should wait for the observed archive journal and keep the second recording available, got %+v and state %v: %v", run, recording["state"], err)
	}
}

func TestRecordingPurgePreservesStoredDwellBoundary(t *testing.T) {
	f := newPurgeTestFixture(t)
	storetest.Exec(t, f.raw, "UPDATE recording_purge_policy SET dwell_ms=86400000.5 WHERE id='recordings'")
	storetest.Exec(t, f.raw, "UPDATE dvr_recording_media SET updated_at=? WHERE recording_id=?", now-purgeDay, writeRecording)
	status, body := f.request("POST", "purge-previews", ownerToken, fmt.Sprintf(`{"items":[{"id":%q,"revision":1,"operationId":%q}]}`, writeRecording, f.hide))
	expect(t, status, body, 409, cleanupError("This media cannot be permanently removed now. The media has not been hidden for the minimum time yet. Nothing was changed."))
	status, body = f.request("GET", "recordings/"+writeRecording, ownerToken, "")
	recording := cleanupObject(t, status, body, 200)
	if recording["canPurge"] != false || recording["eligibleAt"] != float64(now)+0.5 {
		t.Fatal(recording)
	}
	if _, err := os.Stat(f.published); err != nil {
		t.Fatal(err)
	}
}

func TestRecordingPurgeStatusUsesStoredDwellWithoutAuthorizingMalformedValues(t *testing.T) {
	f := newPurgeTestFixture(t)
	storetest.Exec(t, f.raw, "UPDATE dvr_recording_media SET updated_at=? WHERE recording_id=?", now-purgeDay, writeRecording)
	tests := []struct {
		name        string
		raw         any
		eligibleAt  any
		dwellReason bool
		unreadable  bool
	}{
		{"before deadline", purgeDay + 0.5, float64(now) + 0.5, true, false},
		{"at deadline", purgeDay, float64(now), false, false},
		{"after deadline", purgeDay - 0.5, float64(now) - 0.5, false, false},
		{"text", "bad", nil, false, true},
		{"hexadecimal text", "0x5265c00", nil, false, true},
		{"infinity", math.Inf(1), nil, true, true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			storetest.Exec(t, f.raw, "UPDATE recording_purge_policy SET dwell_ms=?", tt.raw)
			status, body := f.request("GET", "recordings/"+writeRecording, ownerToken, "")
			dto := cleanupObject(t, status, body, 200)
			hasDwell := slices.Contains(dto["reasons"].([]any), "dwell")
			if dto["eligibleAt"] != tt.eligibleAt || dto["canPurge"] != !tt.dwellReason || hasDwell != tt.dwellReason {
				t.Fatalf("recording eligibility %v, want deadline %v and dwell reason %v", dto, tt.eligibleAt, tt.dwellReason)
			}
			if tt.unreadable {
				status, body := f.request("POST", "purge-previews", ownerToken, fmt.Sprintf(`{"items":[{"id":%q,"revision":1,"operationId":%q}]}`, writeRecording, f.hide))
				expect(t, status, body, 503, cleanupError("Recording removal settings are unreadable. Nothing was changed."))
			}
		})
	}
}

func withReviewArchive(t *testing.T, f *purgeTestFixture, work func(*recordingcleanup.Archive)) {
	t.Helper()
	box, err := recordingcleanup.LockArchive(f.env.Media.RecordingsRoot, "0123456789abcdef0123456789abcdef", true)
	if err != nil {
		t.Fatal(err)
	}
	defer box.Close()
	if _, err := box.OpenLayout(true); err != nil {
		t.Fatal(err)
	}
	work(box)
}

func writeReviewJournal(t *testing.T, box *recordingcleanup.Archive, id string, format recordingcleanup.JournalFormat, begin any) {
	t.Helper()
	journal, err := box.CreateJournal(id, format, begin, 10)
	if err != nil {
		t.Fatal(err)
	}
	if err := journal.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestOrphanPurgePreservesStoredFractionalRecoveryWindow(t *testing.T) {
	f := orphanPurgeFixtureWithStageAge(t, 7*24*time.Hour+6*time.Hour)
	storetest.Exec(t, f.raw, "UPDATE recording_orphan_purge_policy SET window_days=7.5 WHERE id='recordings'")
	before, err := os.Stat(f.private)
	if err != nil {
		t.Fatal(err)
	}
	status, body := f.request("POST", "purge-previews", ownerToken, f.input())
	if status != 409 || !strings.Contains(body, orphanPurgeItemReasonText["window"]) {
		t.Fatalf("7.25-day-old private slot should be ineligible for a 7.5-day window, got %d %s", status, body)
	}
	after, err := os.Stat(f.private)
	if err != nil || !os.SameFile(before, after) {
		t.Fatalf("review changed the private inode: %v", err)
	}
}
