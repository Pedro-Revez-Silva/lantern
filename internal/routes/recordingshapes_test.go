package routes

import (
	"encoding/json"
	"strings"
	"testing"

	"lantern/internal/store/storetest"
)

const failedRequest = `{"error":"Lantern could not complete this request."}`

func openRecordingViewer(t *testing.T, f *fixture) string {
	t.Helper()
	status, body := f.send("POST", "/api/recordings/"+writeRecording+"/viewer", ownerToken, "{}")
	var opened struct{ ID string }
	if status != 201 || json.Unmarshal([]byte(body), &opened) != nil || opened.ID == "" {
		t.Fatalf("open a viewer: %d %s", status, body)
	}
	return opened.ID
}

func TestAMasterThatIsNotTextFailsWhereNodesStringMethodsThrow(t *testing.T) {
	f := recordingFixture(t)
	viewer := openRecordingViewer(t, f)
	storetest.Exec(t, f.raw, "UPDATE dvr_recordings SET master=CAST('#EXTM3U' AS BLOB) WHERE id=?", writeRecording)
	base := "/api/recordings/" + writeRecording + "/"
	for _, query := range []string{"", "?viewer=" + viewer} {
		status, body := f.send("GET", base+"asset/"+writeAsset+query, ownerToken, "")
		if status != 200 || len(body) != 1001 {
			t.Errorf("asset%s beside a binary master: %d (%d bytes), want Node's 200", query, status, len(body))
		}
		status, body = f.send("GET", base+"master.m3u8"+query, ownerToken, "")
		expect(t, status, body, 500, failedRequest)
		sep := "?"
		if query != "" {
			sep = "&"
		}
		status, body = f.send("GET", base+"track/t1"+query+sep+"cap=720", ownerToken, "")
		expect(t, status, body, 500, failedRequest)
		status, _ = f.send("GET", base+"track/t1"+query, ownerToken, "")
		if status != 200 {
			t.Errorf("uncapped track%s beside a binary master: %d, want 200", query, status)
		}
	}
}

func TestATrackWithADurationThatIsNotANumberFailsWhereNodesToFixedThrows(t *testing.T) {
	f := recordingFixture(t)
	viewer := openRecordingViewer(t, f)
	storetest.Exec(t, f.raw, "INSERT INTO dvr_fragments (id,track_id,run_id,source_key,asset,duration,created_at) VALUES ('f2','t1','run','s2',?,'six',2)", writeAsset)
	for _, query := range []string{"", "?viewer=" + viewer} {
		status, body := f.send("GET", "/api/recordings/"+writeRecording+"/track/t1"+query, ownerToken, "")
		expect(t, status, body, 500, failedRequest)
	}
}

func TestTrackDiscontinuitiesCompareRunIdsAsJavaScriptDoes(t *testing.T) {
	f := recordingFixture(t)
	storetest.Exec(t, f.raw, "DELETE FROM dvr_fragments")
	for i, run := range []string{"1", "1", "'x'", "''", "2", "CAST('b' AS BLOB)", "CAST('b' AS BLOB)", "0", "3"} {
		storetest.Exec(t, f.raw, "INSERT INTO dvr_fragments (id,track_id,run_id,source_key,asset,duration,created_at) VALUES (?, 't1', "+run+", ?, ?, 6, ?)", "f"+string(rune('a'+i)), "s"+string(rune('a'+i)), writeAsset, i)
	}
	status, body := f.send("GET", "/api/recordings/"+writeRecording+"/track/t1", ownerToken, "")
	if status != 200 {
		t.Fatalf("%d %s", status, body)
	}
	marks := make([]bool, 9)
	lines := strings.Split(body, "\n")
	fragment := -1
	for _, line := range lines {
		if strings.HasPrefix(line, "#EXT-X-KEY") {
			fragment++
		}
		if line == "#EXT-X-DISCONTINUITY" {
			marks[fragment+1] = true
		}
	}
	want := []bool{false, false, true, true, false, true, true, true, true}
	for i := range want {
		if marks[i] != want[i] {
			t.Fatalf("discontinuities %v, want %v\n%s", marks, want, body)
		}
	}
}

func TestATrackWithAnUnprovableStartGoesToNodeUnlessItsViewerIsGos(t *testing.T) {
	f := recordingFixture(t)
	viewer := openRecordingViewer(t, f)
	storetest.Exec(t, f.raw, "UPDATE dvr_fragments SET starts_at='2026-11-27' WHERE id='f1'")
	status, _ := f.send("GET", "/api/recordings/"+writeRecording+"/track/t1", ownerToken, "")
	if status != 418 {
		t.Fatalf("a legacy read of an unprovable track: %d, want it handed to Node", status)
	}
	status, body := f.send("GET", "/api/recordings/"+writeRecording+"/track/t1?viewer="+viewer, ownerToken, "")
	if status != 503 {
		t.Fatalf("a Go viewer's read of an unprovable track: %d %s, want 503 rather than Node, which does not know the viewer", status, body)
	}
	status, body = f.send("GET", "/api/recordings/"+writeRecording+"/asset/"+writeAsset+"?viewer="+viewer, ownerToken, "")
	if status != 200 || len(body) != 1001 {
		t.Fatalf("an asset beside the unprovable track: %d", status)
	}
}

func TestARecordingMediaSchemaObjectThatIsNotATableFailsAsNodeDoes(t *testing.T) {
	f := recordingFixture(t)
	storetest.Exec(t, f.raw, "DROP TABLE IF EXISTS dvr_recording_media")
	storetest.Exec(t, f.raw, "CREATE VIEW dvr_recording_media AS SELECT id AS recording_id, 'available' AS state FROM dvr_recordings")
	for _, path := range []string{"/api/recordings", "/api/recordings/" + writeRecording, "/api/recordings/" + writeRecording + "/master.m3u8", "/api/recordings/" + writeRecording + "/asset/" + writeAsset} {
		status, body := f.send("GET", path, ownerToken, "")
		expect(t, status, body, 500, failedRequest)
	}
}

func TestRecordingDetailsWhenTheSectionIsEmpty(t *testing.T) {
	f := recordingFixture(t)
	for _, recording := range []string{writeRecording, "missing", ""} {
		base := "/api/recordings/" + recording
		wantStatus, wantBody := 404, `{"error":"Recording unavailable."}`
		if recording == writeRecording {
			wantStatus = 200
			status, body := f.send("GET", base, ownerToken, "")
			if status != wantStatus {
				t.Fatalf("canonical recording detail returned %d %s", status, body)
			}
			wantBody = body
		}
		for _, suffix := range []string{"//", "//ignored"} {
			t.Run(recording+suffix, func(t *testing.T) {
				status, body := f.send("GET", base+suffix, ownerToken, "")
				expect(t, status, body, wantStatus, wantBody)
			})
		}
	}
}
