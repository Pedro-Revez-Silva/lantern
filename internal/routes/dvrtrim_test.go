package routes

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lantern/internal/store/storetest"
)

func TestDVRTrimStartsWithNodeJobAndRecoversExpiredFinalAttempt(t *testing.T) {
	f := newCaptureFixture(t, func(w http.ResponseWriter, r *http.Request) {
		t.Error("unexpected provider media open", r.URL.Path)
	})
	root := t.TempDir()
	f.live.env.tv.RecordingEditsRoot = root
	d := f.mountTunerRoutes()
	f.seedRecording(dvrTestRecording, "complete", now-60000, now-1000, 0, "")
	identity, orphan := newID(), "job-"+newID()+"-"+newID()
	storetest.Exec(t, f.raw, "INSERT INTO settings VALUES ('recording_storage_id',?)", identity)
	marker, err := trimWorkMarker(identity)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".owner"), []byte(marker), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, orphan), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, "other"), 0700); err != nil {
		t.Fatal(err)
	}
	job := newID()
	storetest.Exec(t, f.raw, `INSERT INTO dvr_edit_jobs (id,source_id,requester_id,requested_start,
		requested_end,start_time,end_time,source_revision,confirmation,copy_title,state,phase,
		attempts,lease_owner,lease_until,created_at,updated_at)
		VALUES (?,?,'owner',1,3,1,3,?,?,'Trim fixture','running','encoding',3,?,?,?,?)`,
		job, dvrTestRecording, strings.Repeat("a", 64), strings.Repeat("b", 64), newID(), now-1, now-10000, now-10000)
	if err := d.Start(t.Context(), f.kernel, true); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, orphan)); !os.IsNotExist(err) {
		t.Fatal("expired scratch still present", err)
	}
	if _, err := os.Stat(filepath.Join(root, "other")); err != nil {
		t.Fatal("unowned scratch was removed", err)
	}
	if _, err := d.DispatchEdit(t.Context(), job); err != nil {
		t.Fatal(err)
	}
	out := f.tunerRequest("GET", "recording-edits/"+job, ownerToken, "", 200)
	if out["state"] != "failed" || out["phase"] != "done" || out["canRetry"] != true || out["message"] !=
		"The trim was interrupted too many times. No copy was saved; the original is unchanged." {
		t.Fatal(out)
	}
}

func TestDVRTrimRefusesUnfinishedSourceAndCancelsQueuedJob(t *testing.T) {
	f := newCaptureFixture(t, func(w http.ResponseWriter, r *http.Request) {
		t.Error("unexpected provider media open", r.URL.Path)
	})
	d := f.mountTunerRoutes()
	d.trim = newDVRTrim(d, f.kernel)
	f.seedRecording(dvrTestRecording, "scheduled", now+30000, now+60000, 0, "")
	out := f.tunerRequest("GET", "recording-edits?recording="+dvrTestRecording, ownerToken, "", 200)
	if out["canTrim"] != false || out["reason"] != "Wait until this recording has finished before trimming it." {
		t.Fatal(out)
	}
	f.tunerRequest("POST", "recording-edits//preview", ownerToken, "{}", 400)
	f.tunerRequest("GET", "recording-edits///other/part", ownerToken, "", 404)
	out = f.tunerRequest("POST", "recording-edits/preview", ownerToken,
		fmt.Sprintf(`{"recordingId":%q,"start":1.1,"end":3.2}`, dvrTestRecording), 409)
	if out["error"] != "Wait until this recording has finished before trimming it." {
		t.Fatal(out)
	}
	job := newID()
	storetest.Exec(t, f.raw, `INSERT INTO dvr_edit_jobs (id,source_id,requester_id,requested_start,
		requested_end,start_time,end_time,source_revision,confirmation,copy_title,state,created_at,updated_at)
		VALUES (?,?,'owner',1.1,3.2,1,3,?,?,'Trim fixture','queued',?,?)`,
		job, dvrTestRecording, strings.Repeat("a", 64), strings.Repeat("b", 64), now-10000, now-10000)
	out = f.tunerRequest("POST", "recording-edits/"+job+"/cancel", ownerToken, "{}", 200)
	if out["state"] != "cancelled" || out["canCancel"] != false || out["copyId"] != nil {
		t.Fatal(out)
	}
	if started, err := d.DispatchEdit(t.Context(), job); err != nil || started {
		t.Fatal(started, err)
	}
}
