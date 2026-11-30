package routes

import (
	"compress/gzip"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"lantern/internal/jsjson"
	"lantern/internal/mediaproc"
	"lantern/internal/nodeenv"
)

func loadArchiveFixture(t *testing.T) ([]byte, []struct {
	Input   []byte
	Epoch   int
	Aligned string
}) {
	t.Helper()
	file, err := os.Open("../livetv/testdata/node-provider-fmp4.json.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	reader, err := gzip.NewReader(file)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	var corpus []struct {
		Init     []byte
		Segments []struct {
			Input   []byte
			Epoch   int
			Aligned string
		}
	}
	if err := json.NewDecoder(reader).Decode(&corpus); err != nil || len(corpus) == 0 {
		t.Fatal(err)
	}
	return corpus[0].Init, corpus[0].Segments
}

func TestProviderArchiveServesNodeIdenticalRetainedFMP4(t *testing.T) {
	availability := mediaproc.New(mediaproc.Config{})
	missing := availability.Available(mediaproc.FFprobe)
	availability.Close()
	if missing != nil {
		t.Skip("ffprobe is needed to validate the fixture")
	}
	init, segments := loadArchiveFixture(t)
	channel := liveChannel("one", "One")
	var providerURL string
	var advertised, mapReads atomic.Int64
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/channels":
			fmt.Fprintf(w, "#EXTM3U\n#EXTINF:-1 tvg-id='one',One\n%s/root.m3u8\n", providerURL)
		case "/root.m3u8":
			w.Header().Set("Content-Type", playlistType)
			io.WriteString(w, "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=320x240,CODECS=\"avc1.4d400d,mp4a.40.2\",FRAME-RATE=25.000\nmedia.m3u8\n")
		case "/media.m3u8":
			w.Header().Set("Content-Type", playlistType)
			io.WriteString(w, "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:1\n#EXT-X-MAP:URI=\"init.mp4\"\n")
			for seq := range advertised.Load() + 1 {
				if seq > 0 && segments[seq].Epoch != segments[seq-1].Epoch {
					io.WriteString(w, "#EXT-X-DISCONTINUITY\n")
				}
				fmt.Fprintf(w, "#EXTINF:1.000000,\nseg/%d.m4s\n", seq)
			}
		case "/init.mp4":
			mapReads.Add(1)
			w.Header().Set("Content-Type", "video/mp4")
			w.Write(init)
		default:
			seq, err := strconv.Atoi(strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/seg/"), ".m4s"))
			if err != nil || seq < 0 || seq >= len(segments) || int64(seq) > advertised.Load() {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "video/mp4")
			w.Write(segments[seq].Input)
		}
	}))
	t.Cleanup(provider.Close)
	providerURL = provider.URL
	env := nodeenv.Options{TV: nodeenv.TV{
		Playlist: providerURL + "/channels", PlaylistDefined: true, Tuners: "1", TunerOwner: "lanternd", TimeshiftMinutes: "1",
	}}
	f := newFixtureWith(t, env)
	key := newRecordingEnv(env).playlistKey
	if _, err := f.raw.Exec("INSERT INTO tv_channels (id,guide_id,name,number,age_rating,source_key) VALUES (?,?,?,1,6,?)", channel, "one", "One", key); err != nil {
		t.Fatal(err)
	}
	catalog, _ := jsjson.Marshal([][2]string{{channel, providerURL + "/root.m3u8"}})
	seedTVGuide(t, f, "UPDATE accounts SET age_limit=NULL WHERE id='home'",
		"INSERT INTO settings VALUES ('tv_playback_catalog_revision','"+digestText(string(catalog))+"')")
	registry := liveRouter(t, f, true, nil)
	lease := startLive(t, f, channel, ownerToken)
	shiftURL := "/api/tv/timeshift/" + lease.ID + "?clock=1"
	if status, body := f.send(http.MethodGet, lease.StreamURL, ownerToken, ""); status != 200 {
		t.Fatal(status, body)
	}
	wait := func(condition func() bool) {
		t.Helper()
		tick := time.NewTicker(10 * time.Millisecond)
		defer tick.Stop()
		timeout := time.NewTimer(15 * time.Second)
		defer timeout.Stop()
		for !condition() {
			select {
			case <-tick.C:
			case <-timeout.C:
				_, body := f.send(http.MethodGet, shiftURL, ownerToken, "")
				t.Fatalf("archive did not advance: %s", body)
			}
		}
	}
	wait(func() bool { return mapReads.Load() >= 1 })
	advertised.Store(7)
	wait(func() bool {
		status, body := f.send(http.MethodGet, shiftURL, ownerToken, "")
		var shift liveShiftDTO
		if status != 200 || json.Unmarshal([]byte(body), &shift) != nil {
			t.Fatal(status, body)
		}
		if !shift.Available && (shift.Reason == nil || *shift.Reason != "starting") {
			t.Fatal(body)
		}
		return shift.Available && shift.Window.Live >= 7
	})
	code, body := f.send(http.MethodPost, shiftURL, ownerToken, `{"oldest":true}`)
	var view liveShiftViewDTO
	if code != 200 || json.Unmarshal([]byte(body), &view) != nil || view.Position != 0 || view.End != 7 || view.PresentationDelay != 0.04 {
		t.Fatal(code, body)
	}
	code, body = f.send(http.MethodGet, view.StreamURL+"&native=stream0.m3u8", ownerToken, "")
	if code != 200 || !strings.Contains(body, "#EXT-X-DISCONTINUITY\n") {
		t.Fatal(code, body)
	}
	var index int
	for line := range strings.SplitSeq(body, "\n") {
		if !strings.HasPrefix(line, "/api/") {
			continue
		}
		code, segment := f.send(http.MethodGet, line, ownerToken, "")
		if digest := fmt.Sprintf("%x", sha256.Sum256([]byte(segment))); code != 200 || digest != segments[index].Aligned {
			t.Fatalf("retained segment %d: HTTP %d, SHA-256 %s, want %s", index, code, digest, segments[index].Aligned)
		}
		index++
	}
	if index != 7 {
		t.Fatal(index)
	}
	if code, body := f.send(http.MethodDelete, "/api/tv/session/"+lease.ID, ownerToken, ""); code != 200 {
		t.Fatal(code, body)
	}
	wait(func() bool {
		registry.mu.Lock()
		defer registry.mu.Unlock()
		return len(registry.slots) == 0
	})
	names, err := os.ReadDir(f.env.Media.LiveCacheRoot + "-lanternd")
	if err != nil || len(names) != 2 {
		t.Fatal(names, err)
	}
}
