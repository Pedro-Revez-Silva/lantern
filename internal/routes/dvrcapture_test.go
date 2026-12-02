package routes

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/livetv"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
)

const dvrTestRecording = "42000000000000000000000000000000"

type captureFixture struct {
	*fixture
	live    *liveRoutes
	channel string
	other   string
	binding string
	clock   atomic.Int64
}

func newCaptureFixture(t *testing.T, streams http.HandlerFunc) *captureFixture {
	t.Helper()
	return newCaptureFixtureWithSource(t, "/master.m3u8", "", streams)
}

func newCaptureFixtureWithSource(t *testing.T, source, mode string, streams http.HandlerFunc) *captureFixture {
	t.Helper()
	var address string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/channels" {
			io.WriteString(w, "#EXTM3U\n#EXTINF:-1 tvg-id=\"playlist-family\",Family fixture\n"+address+source+"\n#EXTINF:-1 tvg-id=\"other\",Another channel\n"+address+"/other.m3u8\n")
			return
		}
		streams(w, r)
	}))
	address = upstream.URL
	t.Cleanup(upstream.Close)
	root := t.TempDir()
	env := nodeenv.Options{
		TV:    nodeenv.TV{Playlist: address + "/channels", PlaylistDefined: true, Tuners: "1", TunerOwner: "lanternd", VideoMode: mode},
		Media: media.Options{RecordingsRoot: filepath.Join(root, "archive"), PlaybackCacheRoot: filepath.Join(root, "vod"), LiveCacheRoot: filepath.Join(root, "live")},
	}
	f := &captureFixture{channel: liveChannel("playlist-family", "Family fixture"), other: liveChannel("other", "Another channel")}
	f.clock.Store(now)
	f.fixture = newFixtureWithClock(t, env, func() time.Time { return time.UnixMilli(f.clock.Load()) })
	catalog := newTVRefresh(env)
	owner, err := livetv.ClaimOwner(f.store.Path())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		f.kernel.Close()
		owner.Close()
	})
	provider := livetv.NewProvider(catalog.source)
	f.live = &liveRoutes{env: catalog.keys, catalog: catalog, provider: provider, viewers: catalog.tuners, owner: owner}
	f.live.viewers.start(f.kernel, f.live.check)
	f.kernel.OnClose(provider.Close)
	storetest.Exec(t, f.raw, "UPDATE accounts SET can_record=1 WHERE id='home'")
	storetest.Exec(t, f.raw, "UPDATE profiles SET can_record=1 WHERE id='owner'")
	storetest.Exec(t, f.raw, "INSERT INTO tv_channels (id,guide_id,name,number,age_rating,source_key) VALUES (?,'playlist-family','Family fixture',1,6,?)", f.channel, catalog.keys.playlistKey)
	storetest.Exec(t, f.raw, "INSERT INTO tv_channels (id,guide_id,name,number,age_rating,source_key) VALUES (?,'other','Another channel',2,6,?)", f.other, catalog.keys.playlistKey)
	pairs := [][2]string{{f.channel, address + source}, {f.other, address + "/other.m3u8"}}
	slices.SortFunc(pairs, func(a, b [2]string) int { return strings.Compare(a[0], b[0]) })
	encoded, _ := jsjson.Marshal(pairs)
	revision := digestText(string(encoded))
	storetest.Exec(t, f.raw, "INSERT INTO settings VALUES ('tv_playback_catalog_revision',?)", revision)
	item := catalog.playbackChannel(t.Context(), f.channel, revision)
	if item.URL == nil {
		t.Fatal("playlist did not match revision")
	}
	f.binding = f.live.recordingBinding(item, f.live.providerSource(item))
	return f
}

func (f *captureFixture) seedRecording(recording, state string, starts, ends, lease int64, token string) {
	f.t.Helper()
	storetest.Exec(f.t, f.raw, `INSERT INTO dvr_recordings (id,profile_id,channel_id,title,starts_at,ends_at,age_rating,
		source_key,state,created_at,updated_at,lease_until,lease_owner,padding_before,padding_after)
		VALUES (?,'owner',?,'DVR fixture',?,?,6,?,?,?,?,?,?,5,5)`, recording, f.channel, starts, ends, f.binding, state, now, now, lease, token)
}

func TestCaptureWritesPaddedHLSAndProducesPlayableArchive(t *testing.T) {
	start, _ := jsdate.ISOString(float64(now - 4000))
	var rangeReads atomic.Int32
	f := newCaptureFixture(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/master.m3u8":
			w.Header().Set("Content-Type", playlistType)
			io.WriteString(w, "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=32000,RESOLUTION=320x240\nchild.m3u8\n")
		case "/child.m3u8":
			w.Header().Set("Content-Type", playlistType)
			io.WriteString(w, "#EXTM3U\n#EXT-X-PROGRAM-DATE-TIME:"+start+"\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:2,\nignored.m4s\n#EXTINF:2,\n#EXT-X-BYTERANGE:4@1\npart.m4s\n#EXTINF:3,\nignored.m4s\n#EXT-X-ENDLIST\n")
		case "/part.m4s":
			if r.Header.Get("Range") != "bytes=1-4" {
				w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
				return
			}
			rangeReads.Add(1)
			w.Header().Set("Content-Range", "bytes 1-4/6")
			w.WriteHeader(http.StatusPartialContent)
			io.WriteString(w, "part")
		case "/init.mp4":
			io.WriteString(w, "init")
		default:
			http.NotFound(w, r)
		}
	})
	f.seedRecording(dvrTestRecording, "recording", now-2000, now+1500, now+30000, "worker")
	claim, err := f.kernel.AcquireIOClaim(t.Context(), "capture", []api.ClaimResource{api.RecordingScope(dvrTestRecording)})
	if err != nil {
		t.Fatal(err)
	}
	defer claim.Release()
	run := captureRun{kernel: f.kernel, live: f.live, archive: &media.ArchiveWriter{}, recording: dvrTestRecording,
		token: "worker", run: "run", channel: f.channel, starts: float64(now - 2000), ends: float64(now + 1500), binding: f.binding, media: claim}
	if err := run.capture(t.Context()); err != nil {
		t.Fatal(err)
	}
	var asset, init string
	var at int64
	if err := f.raw.QueryRow("SELECT asset,init_asset,starts_at FROM dvr_fragments").Scan(&asset, &init, &at); err != nil {
		t.Fatal(err)
	}
	if at != now-2000 || rangeReads.Load() != 1 || asset != media.ArchiveHash([]byte("part")) || init != media.ArchiveHash([]byte("init")) {
		t.Fatal(at, rangeReads.Load(), asset, init)
	}
	for hash, want := range map[string]string{asset: "part", init: "init"} {
		data, err := os.ReadFile(filepath.Join(f.env.Media.RecordingsRoot, "assets", hash+".bin"))
		if err != nil || string(data) != want {
			t.Fatal(string(data), err)
		}
	}
	status, body := f.send(http.MethodGet, "/api/recordings/"+dvrTestRecording+"/asset/"+asset, ownerToken, "")
	if status != 200 || body != "part" {
		t.Fatal(status, body)
	}
}
