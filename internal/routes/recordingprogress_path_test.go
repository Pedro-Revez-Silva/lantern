package routes

import (
	"net/http"
	"testing"
)

func TestRecordingProgressRetainsOwnershipOfNodesRouteForms(t *testing.T) {
	f := recordingFixture(t)
	base := "/api/recordings/" + writeRecording + "/progress"
	status, body := f.send(http.MethodPost, base, ownerToken, `{"position":1}`)
	if status != http.StatusOK {
		t.Fatalf("canonical path returned %d %s", status, body)
	}
	for _, suffix := range []string{"/extra", "//extra/segments"} {
		status, body = f.send(http.MethodPost, base+suffix, ownerToken, `{"position":2}`)
		if status != http.StatusOK {
			t.Fatalf("progress path with suffix %q returned %d %s, want the same 200 as Node", suffix, status, body)
		}
	}
	status, body = f.send(http.MethodPost, "/api/recordings//progress/extra", ownerToken, `{"position":3}`)
	if status != http.StatusNotFound {
		t.Fatalf("progress with an empty recording ID returned %d %s, want the same 404 as Node", status, body)
	}
	var position float64
	if err := f.raw.QueryRow("SELECT position FROM dvr_progress WHERE recording_id=?", writeRecording).Scan(&position); err != nil || position != 2 {
		t.Fatalf("position %v, error %v", position, err)
	}
}
