package routes

import (
	"io"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"lantern/internal/api"
)

func TestDVRRefreshKeepsCaptureAndLiveSessionOnUnchangedChannel(t *testing.T) {
	testDVRRefreshDuringCapture(t, false)
}

func TestDVRRefreshStopsCaptureAndLiveSessionOnChangedChannel(t *testing.T) {
	testDVRRefreshDuringCapture(t, true)
}

func testDVRRefreshDuringCapture(t *testing.T, changeCurrent bool) {
	t.Helper()
	second := make(chan struct{})
	resume := make(chan struct{})
	f := newCaptureFixture(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/master.m3u8":
			w.Header().Set("Content-Type", playlistType)
			io.WriteString(w, "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000\nchild.m3u8\n")
		case "/child.m3u8":
			w.Header().Set("Content-Type", playlistType)
			io.WriteString(w, "#EXTM3U\n#EXTINF:2,\nfirst.ts\n#EXTINF:2,\nsecond.ts\n#EXT-X-ENDLIST\n")
		case "/first.ts":
			w.Header().Set("Content-Type", "video/mp2t")
			io.WriteString(w, "recorded first")
		case "/second.ts":
			close(second)
			select {
			case <-resume:
				w.Header().Set("Content-Type", "video/mp2t")
				io.WriteString(w, "recorded second")
			case <-r.Context().Done():
			}
		default:
			http.NotFound(w, r)
		}
	})
	defer close(resume)
	playlist := filepath.Join(t.TempDir(), "channels.m3u")
	f.live.catalog.keys.tv.Playlist = playlist
	catalog := f.live.catalog.currentCatalog()
	first, other := *catalog.channels[f.channel].URL, *catalog.channels[f.other].URL
	writePlaylist := func() {
		t.Helper()
		text := "#EXTM3U\n#EXTINF:-1 tvg-id=\"playlist-family\",Family fixture\n" + first.String() +
			"\n#EXTINF:-1 tvg-id=\"other\",Another channel\n" + other.String() + "\n"
		if err := os.WriteFile(playlist, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	refresh := func(afterCommit func()) {
		t.Helper()
		err := f.live.catalog.refresh(t.Context(), true, func(commit func(*api.Writing) error) error {
			err := f.kernel.BackgroundWrite(t.Context(), func(b *api.Background) error {
				return commit(b.As(api.Profile{}))
			})
			if err == nil && afterCommit != nil {
				afterCommit()
			}
			return err
		})
		if err != nil || f.live.catalog.currentCatalog().warning != nil {
			t.Fatal(err, f.live.catalog.currentCatalog().warning)
		}
	}
	writePlaylist()
	refresh(nil)
	f.seedRecording(dvrTestRecording, "scheduled", now-3000, now+1500, 0, "")
	d := f.mountTunerRoutes()
	live := startLive(t, f.fixture, f.channel, ownerToken)
	if started, err := d.Dispatch(t.Context(), dvrTestRecording); !started || err != nil {
		t.Fatal(started, err)
	}
	select {
	case <-second:
	case <-time.After(5 * time.Second):
		t.Fatal("second capture request did not start")
	}
	before := f.live.catalog.currentCatalog().revision
	if changeCurrent {
		first.Path = "/replacement.m3u8"
	} else {
		other.Path = "/replacement.m3u8"
	}
	writePlaylist()
	var joined string
	refresh(func() {
		if !changeCurrent {
			f.tunerRequest("POST", "tv/session/"+live.ID, ownerToken, "", 200)
			joined = startLive(t, f.fixture, f.channel, ownerToken).ID
		}
	})
	if f.live.catalog.currentCatalog().revision == before {
		t.Fatal("the playlist change did not commit")
	}
	resume <- struct{}{}
	waitDVR(t, func() bool {
		state, _, _ := f.recordingState()
		return state != "recording"
	})
	state, _, _ := f.recordingState()
	status, body := f.send("POST", "/api/tv/session/"+live.ID, ownerToken, "")
	parts := f.fragmentCount()
	if changeCurrent {
		if state != "partial" || parts != 1 || status != http.StatusConflict && status != http.StatusGone {
			t.Fatalf("state=%s fragments=%d heartbeat=%d %s, want partial, 1, 409 or 410", state, parts, status, body)
		}
	} else {
		if state != "complete" || parts != 2 || status != http.StatusOK {
			t.Fatalf("state=%s fragments=%d heartbeat=%d %s, want complete, 2, 200", state, parts, status, body)
		}
		f.tunerRequest("DELETE", "tv/session/"+joined, ownerToken, "", 200)
		f.tunerRequest("DELETE", "tv/session/"+live.ID, ownerToken, "", 200)
	}
	if slots := f.live.viewers.tunerSnapshot(now).slots; len(slots) != 0 {
		t.Fatal("tuner retained after all subscribers ended", slots)
	}
}
