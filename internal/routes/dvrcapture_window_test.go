package routes

import (
	"io"
	"net/http"
	"testing"
	"time"
)

func TestDVRCaptureWindowPreservesPartialAfterStalledFragment(t *testing.T) {
	opened := make(chan struct{})
	respond := make(chan struct{})
	f := newCaptureFixture(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/master.m3u8":
			w.Header().Set("Content-Type", playlistType)
			io.WriteString(w, "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=32000\nchild.m3u8\n")
		case "/child.m3u8":
			w.Header().Set("Content-Type", playlistType)
			io.WriteString(w, "#EXTM3U\n#EXTINF:2,\nkept.ts\n#EXTINF:2,\nlate.ts\n#EXT-X-ENDLIST\n")
		case "/kept.ts":
			w.Header().Set("Content-Type", "video/mp2t")
			io.WriteString(w, "recorded part")
		case "/late.ts":
			close(opened)
			select {
			case <-respond:
				http.Error(w, "temporarily unavailable", http.StatusServiceUnavailable)
			case <-r.Context().Done():
			}
		default:
			http.NotFound(w, r)
		}
	})
	f.seedRecording(dvrTestRecording, "scheduled", now-1000, now+500, 0, "")
	w := newCaptureWorker(f.kernel, f.live)
	if started, err := w.Dispatch(t.Context(), dvrTestRecording); !started || err != nil {
		t.Fatal(started, err)
	}
	select {
	case <-opened:
	case <-time.After(5 * time.Second):
		t.Fatal("late fragment was not requested")
	}
	if count := f.fragmentCount(); count != 1 {
		t.Fatalf("want one retained fragment before the provider failure, got %d", count)
	}
	f.clock.Store(now + 8501)
	waitDVR(t, func() bool {
		state, _, _ := f.recordingState()
		return state != "recording"
	})
	close(respond)
	var state, message string
	if err := f.raw.QueryRow("SELECT state,message FROM dvr_recordings WHERE id=?", dvrTestRecording).Scan(&state, &message); err != nil {
		t.Fatal(err)
	}
	if state != "partial" || f.fragmentCount() != 1 {
		t.Fatalf("want a partial recording with the one saved fragment, got state=%q, message=%q, fragments=%d", state, message, f.fragmentCount())
	}
}
