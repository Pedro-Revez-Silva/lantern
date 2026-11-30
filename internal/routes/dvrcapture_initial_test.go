package routes

import (
	"io"
	"net/http"
	"sync/atomic"
	"testing"
)

func TestDVRCaptureKeepsInitialMediaPlaylist(t *testing.T) {
	var roots atomic.Int32
	f := newCaptureFixture(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/master.m3u8":
			w.Header().Set("Content-Type", playlistType)
			if roots.Add(1) == 1 {
				io.WriteString(w, "#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:2,\nfirst.ts\n#EXT-X-ENDLIST\n")
				return
			}
			w.WriteHeader(http.StatusServiceUnavailable)
		case "/first.ts":
			w.Header().Set("Content-Type", "video/mp2t")
			io.WriteString(w, "recorded fragment")
		default:
			http.NotFound(w, r)
		}
	})
	f.seedRecording(dvrTestRecording, "scheduled", now-3000, now+1500, 0, "")
	w := newCaptureWorker(f.kernel, f.live)
	if started, err := w.Dispatch(t.Context(), dvrTestRecording); !started || err != nil {
		t.Fatal(started, err)
	}
	waitDVR(t, func() bool {
		state, _, _ := f.recordingState()
		return state != "recording"
	})
	state, _, _ := f.recordingState()
	if parts := f.fragmentCount(); state != "complete" || parts != 1 || roots.Load() != 1 {
		t.Fatalf("state=%s fragments=%d root requests=%d, want complete, 1, 1", state, parts, roots.Load())
	}
}
