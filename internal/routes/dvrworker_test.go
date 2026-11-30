package routes

import (
	"io"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/livetv"
	"lantern/internal/store/storetest"
)

func waitDVR(t *testing.T, check func() bool) {
	t.Helper()
	timer := time.NewTimer(10 * time.Second)
	defer timer.Stop()
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for !check() {
		select {
		case <-timer.C:
			t.Fatal("DVR did not reach the expected state")
		case <-ticker.C:
		}
	}
}

func (f *captureFixture) recordingState() (string, int64, int64) {
	f.t.Helper()
	var state string
	var retry, lease int64
	if err := f.raw.QueryRow("SELECT state,retry_at,lease_until FROM dvr_recordings WHERE id=?", dvrTestRecording).Scan(&state, &retry, &lease); err != nil {
		f.t.Fatal(err)
	}
	return state, retry, lease
}

func (f *captureFixture) fragmentCount() int {
	f.t.Helper()
	var count int
	if err := f.raw.QueryRow("SELECT count(*) FROM dvr_fragments").Scan(&count); err != nil {
		f.t.Fatal(err)
	}
	return count
}

func TestCaptureDispatchResumesAfterOwnerRestartsWithoutDuplicatingFragments(t *testing.T) {
	var phase atomic.Int32
	f := newCaptureFixture(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/master.m3u8":
			w.Header().Set("Content-Type", playlistType)
			io.WriteString(w, "#EXTM3U\n#EXTINF:2,\nfirst.ts\n")
			if phase.Load() != 0 {
				io.WriteString(w, "#EXTINF:2,\nsecond.ts\n#EXT-X-ENDLIST\n")
			}
		case "/first.ts", "/second.ts":
			w.Header().Set("Content-Type", "video/mp2t")
			io.WriteString(w, r.URL.Path)
		default:
			http.NotFound(w, r)
		}
	})
	f.seedRecording(dvrTestRecording, "scheduled", now-1000, now+30000, 0, "")
	old := newCaptureWorker(f.kernel, f.live)
	var started atomic.Int32
	var concurrent sync.WaitGroup
	for range 8 {
		concurrent.Go(func() {
			ok, err := old.Dispatch(t.Context(), dvrTestRecording)
			if err != nil {
				t.Error(err)
			}
			if ok {
				started.Add(1)
			}
		})
	}
	concurrent.Wait()
	if started.Load() != 1 {
		t.Fatal("capture was dispatched", started.Load(), "times")
	}
	waitDVR(t, func() bool { return f.fragmentCount() == 1 })
	var firstID, firstRun string
	if err := f.raw.QueryRow("SELECT id,run_id FROM dvr_fragments").Scan(&firstID, &firstRun); err != nil {
		t.Fatal(err)
	}
	if rival, err := livetv.ClaimOwner(f.store.Path()); err == nil {
		rival.Close()
		t.Fatal("second tuner owner acquired the lock during capture")
	}
	f.kernel.Close()
	state, _, lease := f.recordingState()
	if state != "recording" || lease != 0 {
		t.Fatal(state, lease)
	}
	f.live.owner.Close()

	storetest.Exec(t, f.raw, "UPDATE dvr_recordings SET lease_until=? WHERE id=?", now+60000, dvrTestRecording)
	phase.Store(1)
	f.clock.Store(now + 29000)
	owner, err := livetv.ClaimOwner(f.store.Path())
	if err != nil {
		t.Fatal(err)
	}
	kernel := api.NewKernel(api.Options{Store: f.store, Clock: func() time.Time { return time.UnixMilli(f.clock.Load()) }})
	t.Cleanup(func() {
		kernel.Close()
		owner.Close()
	})
	catalog := newTVRefresh(f.env)
	live := &liveRoutes{env: catalog.keys, catalog: catalog, provider: livetv.NewProvider(catalog.source), viewers: catalog.tuners, owner: owner}
	kernel.OnClose(live.provider.Close)
	live.viewers.start(kernel, live.check)
	next := newCaptureWorker(kernel, live)
	if ok, err := next.Dispatch(t.Context(), dvrTestRecording); ok || err != nil {
		t.Fatal(ok, err)
	}
	if err := next.Recover(t.Context()); err != nil {
		t.Fatal(err)
	}
	kernel.Go(next.Run)
	waitDVR(t, func() bool {
		state, _, _ := f.recordingState()
		return state == "complete"
	})
	if count := f.fragmentCount(); count != 2 {
		t.Fatal("restart created", count, "fragments")
	}
	var kept, otherRun bool
	if err := f.raw.QueryRow("SELECT EXISTS(SELECT 1 FROM dvr_fragments WHERE id=?),EXISTS(SELECT 1 FROM dvr_fragments WHERE run_id<>?)",
		firstID, firstRun).Scan(&kept, &otherRun); err != nil || !kept || !otherRun {
		t.Fatal(kept, otherRun, err)
	}
	var starts int
	if err := f.raw.QueryRow("SELECT count(*) FROM dvr_events WHERE kind='started'").Scan(&starts); err != nil || starts != 2 {
		t.Fatal(starts, err)
	}
}

func TestCaptureRetriesWhileAnotherChannelHoldsTheOnlyTuner(t *testing.T) {
	var providerReads atomic.Int32
	f := newCaptureFixture(t, func(w http.ResponseWriter, r *http.Request) {
		providerReads.Add(1)
		w.Header().Set("Content-Type", playlistType)
		io.WriteString(w, "#EXTM3U\n#EXT-X-ENDLIST\n")
	})
	f.seedRecording(dvrTestRecording, "scheduled", now-1000, now+20000, 0, "")
	registry := f.live.viewers
	registry.mu.Lock()
	occupied, err := registry.acquireSlotLocked(liveSource{channel: "watching"})
	registry.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	worker := newCaptureWorker(f.kernel, f.live)
	if ok, err := worker.Dispatch(t.Context(), ""); !ok || err != nil {
		t.Fatal(ok, err)
	}
	waitDVR(t, func() bool {
		state, retry, _ := f.recordingState()
		return state == "scheduled" && retry == now+5000
	})
	if providerReads.Load() != 0 {
		t.Fatal("capture contacted provider with no tuner", providerReads.Load())
	}
	registry.mu.Lock()
	registry.releaseSlotLocked(occupied)
	registry.mu.Unlock()
	f.clock.Store(now + 5100)
	f.kernel.Go(worker.Run)
	waitDVR(t, func() bool {
		state, _, _ := f.recordingState()
		return state == "failed"
	})
	if providerReads.Load() != 1 {
		t.Fatal("direct media playlist reads", providerReads.Load())
	}
}

func TestCaptureExpiredWindowRetainsPartialMediaAndDoesNotOpenProvider(t *testing.T) {
	f := newCaptureFixture(t, func(http.ResponseWriter, *http.Request) { t.Error("expired recording opened the provider") })
	f.seedRecording(dvrTestRecording, "recording", now-20000, now-9000, now-1000, "expired")
	storetest.Exec(t, f.raw, "INSERT INTO dvr_tracks VALUES ('track',?,0,'video','{}')", dvrTestRecording)
	storetest.Exec(t, f.raw, "INSERT INTO dvr_fragments (id,track_id,run_id,source_key,asset,duration,created_at) VALUES ('fragment','track','initial','key','hash',2,?)", now-15000)
	worker := newCaptureWorker(f.kernel, f.live)
	if err := worker.expireWindows(t.Context()); err != nil {
		t.Fatal(err)
	}
	state, _, lease := f.recordingState()
	if state != "partial" || lease != 0 || f.fragmentCount() != 1 {
		t.Fatal(state, lease, f.fragmentCount())
	}
}

func TestCaptureWindowCancelsAStalledProviderAndReleasesItsSlot(t *testing.T) {
	stalling := make(chan struct{})
	f := newCaptureFixture(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/master.m3u8":
			w.Header().Set("Content-Type", playlistType)
			io.WriteString(w, "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=32000\nstalled.m3u8\n")
		case "/stalled.m3u8":
			w.Header().Set("Content-Type", playlistType)
			w.WriteHeader(http.StatusOK)
			w.(http.Flusher).Flush()
			close(stalling)
			<-r.Context().Done()
		default:
			http.NotFound(w, r)
		}
	})
	f.seedRecording(dvrTestRecording, "scheduled", now-1000, now+500, 0, "")
	worker := newCaptureWorker(f.kernel, f.live)
	if ok, err := worker.Dispatch(t.Context(), dvrTestRecording); !ok || err != nil {
		t.Fatal(ok, err)
	}
	select {
	case <-stalling:
	case <-time.After(10 * time.Second):
		t.Fatal("capture did not open the stalling resource")
	}
	f.clock.Store(now + 8500)
	waitDVR(t, func() bool {
		state, _, _ := f.recordingState()
		return state == "failed"
	})
	var message string
	if err := f.raw.QueryRow("SELECT message FROM dvr_recordings WHERE id=?", dvrTestRecording).Scan(&message); err != nil {
		t.Fatal(err)
	}
	if message != "No usable media was captured." {
		t.Fatal(message)
	}
	f.live.viewers.mu.Lock()
	slots := len(f.live.viewers.slots)
	f.live.viewers.mu.Unlock()
	if slots != 0 {
		t.Fatal("the timed-out provider still holds a tuner")
	}
}

func TestCapturePriorityDecidesWhichDueChannelAdmitsFirst(t *testing.T) {
	highOpened := make(chan struct{})
	f := newCaptureFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/master.m3u8" {
			t.Error("lower-priority capture opened the provider", r.URL.Path)
			http.NotFound(w, r)
			return
		}
		close(highOpened)
		<-r.Context().Done()
	})
	low := "99000000000000000000000000000000"
	f.seedRecording(low, "scheduled", now-3000, now+20000, 0, "")
	f.seedRecording(dvrTestRecording, "scheduled", now-1000, now+20000, 0, "")
	current := f.live.catalog.currentCatalog()
	item := current.channels[f.other]
	storetest.Exec(t, f.raw, "UPDATE dvr_recordings SET channel_id=?,source_key=?,priority=10 WHERE id=?",
		f.other, f.live.recordingBinding(item, f.live.providerSource(item, current.revision)), low)
	worker := newCaptureWorker(f.kernel, f.live)
	for range 2 {
		if ok, err := worker.Dispatch(t.Context(), ""); !ok || err != nil {
			t.Fatal(ok, err)
		}
	}
	select {
	case <-highOpened:
	case <-time.After(10 * time.Second):
		t.Fatal("higher-priority capture did not open the provider")
	}
	waitDVR(t, func() bool {
		var retry int64
		if err := f.raw.QueryRow("SELECT retry_at FROM dvr_recordings WHERE id=?", low).Scan(&retry); err != nil {
			t.Fatal(err)
		}
		return retry == now+5000
	})
}
