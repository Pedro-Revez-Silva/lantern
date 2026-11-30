package routes

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/livetv"
	"lantern/internal/nodeenv"
)

type shiftTestArchive struct {
	mu         sync.Mutex
	entries    []livetv.ShiftEntry
	generation uint64
}

func (a *shiftTestArchive) set(first, end int, generation uint64) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.generation = generation
	a.entries = nil
	for seq := first; seq < end; seq++ {
		a.entries = append(a.entries, livetv.ShiftEntry{
			Sequence: int64(seq), Name: fmt.Sprintf("seg0-%09d.ts", seq), Start: float64(seq), Duration: 1,
		})
	}
}

func (a *shiftTestArchive) state() livetv.ShiftState {
	return livetv.ShiftState{Bounds: livetv.ProviderShiftBounds(a.entries), Generation: a.generation, PresentationDelay: 0.04}
}

func (a *shiftTestArchive) State() livetv.ShiftState {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.state()
}

func (a *shiftTestArchive) Snapshot(target livetv.ShiftTarget) (livetv.ShiftSnapshot, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	state := a.state()
	if state.Bounds == nil {
		return livetv.ShiftSnapshot{}, api.Fail(409, livetv.ShiftStarting)
	}
	return livetv.ProviderShiftSnapshot(a.entries, *state.Bounds, target, state,
		"#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=320x240\nstream0.m3u8\n")
}

func (a *shiftTestArchive) Segment(_ context.Context, generation uint64, name string, head bool, check func() error) (io.ReadCloser, error) {
	if err := check(); err != nil {
		return nil, err
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, entry := range a.entries {
		if a.generation == generation && entry.Name == name {
			if head {
				return nil, nil
			}
			return io.NopCloser(strings.NewReader(entry.Name)), nil
		}
	}
	return nil, api.Fail(410, livetv.ShiftPruned)
}

func TestTVPlaybackSnapshotContinuationExpiryAndReturnToLive(t *testing.T) {
	channel := liveChannel("one", "One")
	var providerURL string
	var providerReads atomic.Int64
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		providerReads.Add(1)
		if r.URL.Path == "/channels" {
			fmt.Fprintf(w, "#EXTM3U\n#EXTINF:-1 tvg-id='one',One\n%s/root.m3u8\n", providerURL)
			return
		}
		w.Header().Set("Content-Type", playlistType)
		io.WriteString(w, "#EXTM3U\n#EXTINF:1,\nlive.ts\n")
	}))
	t.Cleanup(provider.Close)
	providerURL = provider.URL
	env := nodeenv.Options{TV: nodeenv.TV{
		Playlist: providerURL + "/channels", PlaylistDefined: true, Tuners: "1", TunerOwner: "lanternd", TimeshiftMinutes: "1",
	}}
	var clock atomic.Int64
	clock.Store(now)
	f := newFixtureWithClock(t, env, func() time.Time { return time.UnixMilli(clock.Load()) })
	key := newRecordingEnv(env).playlistKey
	if _, err := f.raw.Exec("INSERT INTO tv_channels (id,guide_id,name,number,age_rating,source_key) VALUES (?,?,?,1,6,?)",
		channel, "one", "One", key); err != nil {
		t.Fatal(err)
	}
	catalog, _ := jsjson.Marshal([][2]string{{channel, providerURL + "/root.m3u8"}})
	seedTVGuide(t, f, "UPDATE accounts SET age_limit=NULL WHERE id='home'",
		"INSERT INTO settings VALUES ('tv_playback_catalog_revision','"+digestText(string(catalog))+"')")
	registry := liveRouter(t, f, true, nil)
	lease := startLive(t, f, channel, ownerToken)
	second := startLive(t, f, channel, memberToken)
	address := "/api/tv/timeshift/" + lease.ID
	check := func(method, path, token, body string, want int) string {
		t.Helper()
		status, raw := f.send(method, path, token, body)
		if status != want {
			t.Fatalf("%s %s: %d %s, want %d", method, path, status, raw, want)
		}
		return raw
	}
	if lease.Timeshift.Reason == nil || *lease.Timeshift.Reason != "starting" || lease.Timeshift.Maximum != 60 ||
		second.Timeshift.Reason == nil || *second.Timeshift.Reason != "restricted" {
		t.Fatal(lease, second)
	}
	archive := new(shiftTestArchive)
	archive.set(0, 24, 1)
	registry.mu.Lock()
	registry.sessions[lease.ID].slot.shift = &liveArchive{ShiftArchive: archive, seconds: 60}
	registry.mu.Unlock()
	if raw := check("GET", address, ownerToken, "", 200); !strings.Contains(raw, `"reason":"update"`) {
		t.Fatal(raw)
	}
	check("GET", address, memberToken, "", 403)
	check("POST", "/api/tv/timeshift/"+second.ID+"?clock=1", memberToken, `{"oldest":true}`, 403)
	check("POST", address, ownerToken, `{"at":0,"oldest":true}`, 400)
	check("POST", address, ownerToken, `{"oldest":true}`, 409)
	reads := providerReads.Load()
	check("GET", address+"?clock=1", ownerToken, "", 200)
	view := func(body string) liveShiftViewDTO {
		t.Helper()
		var result liveShiftViewDTO
		raw := check("POST", address, ownerToken, body, 200)
		if err := json.Unmarshal([]byte(raw), &result); err != nil || result.ID == "" ||
			result.PresentationDelay != 0.04 || result.Lease != 45 {
			t.Fatal(raw, err)
		}
		return result
	}
	paused := view(`{"behind":0}`)
	if paused.Start != 0 || paused.End != 24 || paused.Position != 20 || !paused.Clamped {
		t.Fatal(paused)
	}
	master := check("GET", paused.StreamURL+"&cap=240", ownerToken, "", 200)
	variantURL := paused.StreamURL + "&native=stream0.m3u8&cap=240"
	if !strings.Contains(master, "\n"+variantURL+"\n") {
		t.Fatal(master)
	}
	check("GET", paused.StreamURL+"&cap=239", ownerToken, "", 422)
	check("GET", paused.StreamURL+"&native=stream9.m3u8", ownerToken, "", 404)
	check("GET", paused.StreamURL+"&resource=other", ownerToken, "", 403)
	check("GET", paused.StreamURL+"&view=other", ownerToken, "", 403)
	check("GET", second.StreamURL+"&view="+paused.ID, memberToken, "", 403)
	first := check("GET", variantURL, ownerToken, "", 200)
	if !strings.Contains(first, "#EXT-X-PLAYLIST-TYPE:VOD") || !strings.HasSuffix(first, "#EXT-X-ENDLIST\n") {
		t.Fatal(first)
	}
	segment := paused.StreamURL + "&native=seg0-000000000.ts"
	if got := check("GET", segment, ownerToken, "", 200); got != "seg0-000000000.ts" {
		t.Fatal(got)
	}
	if got := check("HEAD", segment, ownerToken, "", 200); got != "" {
		t.Fatal(got)
	}
	archive.set(3, 34, 1)
	if got := check("GET", variantURL, ownerToken, "", 200); got != first {
		t.Fatal("frozen playlist changed", got)
	}
	check("HEAD", segment, ownerToken, "", 410)
	check("GET", segment, ownerToken, "", 410)
	check("POST", address, ownerToken, `{"at":0}`, 410)
	check("GET", variantURL, ownerToken, "", 200)
	continued := view(fmt.Sprintf(`{"at":%g}`, paused.End))
	if continued.Position != paused.End || continued.End != 34 || continued.Start != 3 {
		t.Fatal(continued)
	}
	check("GET", variantURL, ownerToken, "", 410)
	oldest := view(`{"oldest":true}`)
	if oldest.Position != 3 || oldest.Oldest != 3 || oldest.Clamped {
		t.Fatal(oldest)
	}
	archive.set(3, 36, 2)
	check("GET", oldest.StreamURL, ownerToken, "", 410)
	latest := view(`{"at":14.75}`)
	if latest.Position != 14 {
		t.Fatal(latest)
	}
	for range 4 {
		clock.Add(40_000)
		check("GET", address, ownerToken, "", 200)
	}
	clock.Add(20_000)
	if raw := check("GET", address, ownerToken, "", 200); !strings.Contains(raw, latest.ID) {
		t.Fatal("snapshot missing at its expiry boundary:", raw)
	}
	check("GET", latest.StreamURL, ownerToken, "", 200)
	clock.Add(1)
	if raw := check("GET", address, ownerToken, "", 200); !strings.Contains(raw, `"view":null`) {
		t.Fatal("status advertised an expired snapshot:", raw)
	}
	check("GET", latest.StreamURL, ownerToken, "", 410)

	swept := view(`{"oldest":true}`)
	for range 4 {
		clock.Add(40_000)
		check("GET", address, ownerToken, "", 200)
	}
	clock.Add(20_001)
	registry.sweep(t.Context(), func(context.Context, *liveSession) error { return nil })
	registry.mu.Lock()
	session := registry.sessions[lease.ID]
	registry.mu.Unlock()
	session.shiftMu.Lock()
	expiredView := session.view
	session.shiftMu.Unlock()
	if expiredView != nil {
		t.Fatal("sweep retained the expired snapshot", expiredView.ID)
	}
	check("GET", swept.StreamURL, ownerToken, "", 410)

	returning := view(`{"oldest":true}`)
	check("DELETE", address, memberToken, "", 403)
	check("DELETE", address, ownerToken, "", 200)
	check("DELETE", address, ownerToken, "", 200)
	check("GET", returning.StreamURL, ownerToken, "", 410)
	if raw := check("GET", address, ownerToken, "", 200); !strings.Contains(raw, `"view":null`) {
		t.Fatal(raw)
	}
	if got := providerReads.Load(); got != reads {
		t.Fatalf("the view made %d upstream reads", got-reads)
	}
	check("GET", lease.StreamURL, ownerToken, "", 200)
	restricted := view(`{"oldest":true}`)
	seedTVGuide(t, f, "UPDATE accounts SET age_limit=16 WHERE id='home'")
	check("GET", restricted.StreamURL, ownerToken, "", 403)
	seedTVGuide(t, f, "UPDATE accounts SET age_limit=NULL WHERE id='home'")
	check("GET", restricted.StreamURL, ownerToken, "", 410)
	clock.Add(45_001)
	check("GET", address, ownerToken, "", 410)
}

func TestLiveTimeshiftReportsDirectProviderMedia(t *testing.T) {
	channel := liveChannel("one", "One")
	var address string
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/channels" {
			fmt.Fprintf(w, "#EXTM3U\n#EXTINF:-1 tvg-id='one',One\n%s/live.mp4\n", address)
			return
		}
		w.Header().Set("Content-Type", "video/mp4")
		io.WriteString(w, "live media")
	}))
	t.Cleanup(provider.Close)
	address = provider.URL
	env := nodeenv.Options{TV: nodeenv.TV{
		Playlist: address + "/channels", PlaylistDefined: true, TunerOwner: "lanternd", TimeshiftMinutes: "1",
	}}
	f := newFixtureWith(t, env)
	if _, err := f.raw.Exec("INSERT INTO tv_channels (id,guide_id,name,number,age_rating,source_key) VALUES (?,?,?,1,6,?)",
		channel, "one", "One", newRecordingEnv(env).playlistKey); err != nil {
		t.Fatal(err)
	}
	catalog, _ := jsjson.Marshal([][2]string{{channel, address + "/live.mp4"}})
	seedTVGuide(t, f, "UPDATE accounts SET age_limit=NULL WHERE id='home'",
		"INSERT INTO settings VALUES ('tv_playback_catalog_revision','"+digestText(string(catalog))+"')")
	liveRouter(t, f, true, nil)
	lease := startLive(t, f, channel, ownerToken)
	if lease.Timeshift.Reason == nil || *lease.Timeshift.Reason != "starting" {
		t.Fatal(lease.Timeshift)
	}
	status, body := f.send(http.MethodGet, lease.StreamURL, ownerToken, "")
	expect(t, status, body, 200, "live media")
	status, body = f.send(http.MethodGet, "/api/tv/timeshift/"+lease.ID, ownerToken, "")
	if status != 200 || !strings.Contains(body, `"reason":"provider"`) {
		t.Fatal(status, body)
	}
}
