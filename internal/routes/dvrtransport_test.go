package routes

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/mediaproc"
	"lantern/internal/store/storetest"
)

func TestCaptureSharesNativeTransportWithLivePlayback(t *testing.T) {
	runner := mediaproc.New(mediaproc.Config{})
	defer runner.Close()
	if runner.Available(mediaproc.FFmpeg) != nil || runner.Available(mediaproc.FFprobe) != nil {
		t.Skip("ffmpeg and ffprobe are required for raw TV capture")
	}
	_, segments := loadArchiveFixture(t, "node-provider-ts.json.gz", 0)
	for _, variant := range []struct{ path, mode string }{{"/record.ts", "copy"}, {"/extensionless", "adaptive"}, {"/selected.ts", "copy"}} {
		t.Run(strings.TrimPrefix(variant.path, "/"), func(t *testing.T) {
			selected := variant.path == "/selected.ts"
			media := segments
			if selected {
				var corpus struct{ Input []byte }
				loadArchiveCorpus(t, "node-programme-filter.json.gz", &corpus)
				media = []archiveFixtureSegment{{Input: corpus.Input}}
			}
			var reads atomic.Int32
			sourceStarted := make(chan struct{})
			f := newCaptureFixtureWithSource(t, variant.path, variant.mode, func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != variant.path {
					http.NotFound(w, r)
					return
				}
				if reads.Add(1) == 1 {
					close(sourceStarted)
				}
				w.Header().Set("Content-Type", "video/mp2t")
				for _, segment := range media {
					if _, err := w.Write(segment.Input); err != nil {
						return
					}
				}
				w.(http.Flusher).Flush()
				<-r.Context().Done()
			})
			router, disabled, err := api.NewRouter(t.Context(), f.kernel, f.live.routes(), api.Selection{Groups: []string{TVPlaybackGroup}})
			if err != nil || len(disabled) != 0 {
				t.Fatal(err, disabled)
			}
			f.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if handler, ok := router.Claim(r); ok {
					handler.ServeHTTP(w, r)
				} else {
					http.NotFound(w, r)
				}
			}))
			t.Cleanup(f.server.Close)
			at := time.Now().UnixMilli()
			f.clock.Store(at)
			storetest.Exec(t, f.raw, "UPDATE accounts SET age_limit=NULL WHERE id='home'")
			storetest.Exec(t, f.raw, "UPDATE devices SET expires_at=?", at+86400000)
			storetest.Exec(t, f.raw, "UPDATE account_sessions SET expires_at=?", at+86400000)
			if selected {
				catalogue := f.live.catalog.currentCatalog()
				item := catalogue.channels[f.channel]
				salt := []byte(strings.Repeat("s", 32))
				revision := *tvProgrammeSourceRevision(f.channel, item.URL.String(), salt)
				storetest.Exec(t, f.raw, "INSERT INTO settings VALUES ('tv_programme_source_salt',?)", fmt.Sprintf("%x", salt))
				f.live.catalog.selection = tvSelection{entries: map[string]tvSelectionEntry{f.channel: {programme: 7, revision: revision}}}
				f.binding = f.live.recordingBinding(item, f.live.providerSource(item, catalogue.revision))
				nodeBinding := digestText(f.live.catalog.signature + ":" + f.channel + ":" + item.URL.Scheme + "://" + item.URL.Host + ":video-mode=copy:programme=7:" + revision)
				if f.binding != nodeBinding {
					t.Fatal(f.binding, nodeBinding)
				}
			}
			f.seedRecording(dvrTestRecording, "scheduled", at-2000, at+45000, 0, "")
			worker := newCaptureWorker(f.kernel, f.live)
			if ok, err := worker.Dispatch(t.Context(), dvrTestRecording); !ok || err != nil {
				t.Fatal(ok, err)
			}
			select {
			case <-sourceStarted:
			case <-time.After(15 * time.Second):
				t.Fatal("recording did not open its provider")
			}
			viewer := startLive(t, f.fixture, f.channel, ownerToken)
			status, playlist := f.send(http.MethodGet, viewer.StreamURL, ownerToken, "")
			if status != 200 || !strings.Contains(playlist, "native=stream0.m3u8") {
				t.Fatal(status, playlist)
			}
			if selected && (!strings.Contains(playlist, "RESOLUTION=320x240") || strings.Contains(playlist, "640x360")) {
				t.Fatal(playlist)
			}
			deadline := time.Now().Add(12 * time.Second)
			for f.fragmentCount() == 0 && time.Now().Before(deadline) {
				time.Sleep(25 * time.Millisecond)
			}
			if f.fragmentCount() == 0 {
				var state, problem string
				if err := f.raw.QueryRow("SELECT state,COALESCE(message,'') FROM dvr_recordings WHERE id=?", dvrTestRecording).Scan(&state, &problem); err != nil {
					t.Fatal(err)
				}
				_, playlist := f.send(http.MethodGet, viewer.StreamURL+"&native=stream0.m3u8", ownerToken, "")
				t.Fatalf("capture state %s, error %q, playlist %q", state, problem, playlist)
			}
			if reads.Load() != 1 {
				t.Fatal("capture and playback opened", reads.Load(), "provider streams")
			}
			var asset, track, key string
			var originalDate float64
			if err := f.raw.QueryRow("SELECT asset,track_id,source_key,starts_at FROM dvr_fragments ORDER BY created_at LIMIT 1").Scan(&asset, &track, &key, &originalDate); err != nil {
				t.Fatal(err)
			}
			bytes, err := os.ReadFile(filepath.Join(f.env.Media.RecordingsRoot, "assets", asset+".bin"))
			if err != nil || len(bytes) < 188 || len(bytes)%188 != 0 || bytes[0] != 0x47 {
				t.Fatal(len(bytes), err)
			}
			if err := f.kernel.BackgroundRead(t.Context(), func(b *api.Background) error {
				restartedDate := originalDate + 20001
				duplicate, err := fragmentDuplicate(b, track, "new-run", key, &restartedDate, asset, true)
				if err == nil && !duplicate {
					t.Error("the same native segment would be stored again under a regenerated programme date")
				}
				return err
			}); err != nil {
				t.Fatal(err)
			}
			storetest.Exec(t, f.raw, "UPDATE dvr_recordings SET state='cancelled' WHERE id=?", dvrTestRecording)
			worker.Interrupt(dvrTestRecording)
			if status, body := f.send(http.MethodGet, viewer.StreamURL, ownerToken, ""); status != 200 {
				t.Fatal(status, body)
			}
		})
	}
}
