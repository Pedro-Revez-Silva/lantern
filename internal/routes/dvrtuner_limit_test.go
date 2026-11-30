package routes

import (
	"io"
	"net/http"
	"testing"
	"time"
)

func TestDVRCaptureCountsTowardTheSharedViewerLimit(t *testing.T) {
	opened := make(chan struct{})
	f := newCaptureFixture(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", playlistType)
		io.WriteString(w, "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=32000\nchild.m3u8\n")
		if r.URL.Path == "/child.m3u8" {
			close(opened)
			w.(http.Flusher).Flush()
			<-r.Context().Done()
		}
	})
	dvr := f.mountTunerRoutes()
	f.seedRecording(dvrTestRecording, "scheduled", now-1000, now+30000, 0, "")
	if started, err := dvr.Dispatch(t.Context(), dvrTestRecording); !started || err != nil {
		t.Fatal(started, err)
	}
	select {
	case <-opened:
	case <-time.After(5 * time.Second):
		t.Fatal("capture did not open the child playlist")
	}
	sessions := make([]string, 0, 256)
	for range 255 {
		sessions = append(sessions, startLive(t, f.fixture, f.channel, ownerToken).ID)
	}
	const message = "Too many live viewers are connected."
	refusal := f.tunerRequest("POST", "tv/playback/"+f.channel, ownerToken, "", 503)
	if refusal["error"] != message {
		t.Fatal(refusal)
	}
	const secondRecording = "43000000000000000000000000000000"
	f.seedRecording(secondRecording, "scheduled", now-1000, now+30000, 0, "")
	if started, err := dvr.Dispatch(t.Context(), secondRecording); !started || err != nil {
		t.Fatal(started, err)
	}
	waitDVR(t, func() bool {
		var state, reason string
		if err := f.raw.QueryRow("SELECT state,message FROM dvr_recordings WHERE id=?", secondRecording).Scan(&state, &reason); err != nil {
			t.Fatal(err)
		}
		if state == "recording" {
			return false
		}
		if state != "failed" || reason != message {
			t.Fatal(state, reason)
		}
		return true
	})
	dvr.worker.Interrupt(dvrTestRecording)
	waitDVR(t, func() bool {
		state, _, _ := f.recordingState()
		return state != "recording"
	})
	sessions = append(sessions, startLive(t, f.fixture, f.channel, ownerToken).ID)
	for _, session := range sessions {
		f.tunerRequest("DELETE", "tv/session/"+session, ownerToken, "", 200)
	}
	if slots := f.live.viewers.tunerSnapshot(now).slots; len(slots) != 0 {
		t.Fatal("tuner retained after all subscribers ended", slots)
	}
}
