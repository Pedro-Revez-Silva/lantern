package routes

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"lantern/internal/jsjson"
	"lantern/internal/mediaproc"
	"lantern/internal/nodeenv"
)

func TestNativeTransportSharesProviderAndServesHLS(t *testing.T) {
	runner := mediaproc.New(mediaproc.Config{})
	defer runner.Close()
	if runner.Available(mediaproc.FFmpeg) != nil || runner.Available(mediaproc.FFprobe) != nil {
		t.Skip("ffmpeg and ffprobe are required for raw TV playback")
	}
	for _, item := range []struct{ path, mode, retention string }{
		{"/raw.ts", "copy", ""}, {"/extensionless", "adaptive", ""}, {"/rewind.ts", "adaptive", "1"}, {"/selected.ts", "copy", ""},
	} {
		t.Run(strings.Trim(item.path, "/"), func(t *testing.T) { testNativeTransport(t, item.path, item.mode, item.retention) })
	}
}

func testNativeTransport(t *testing.T, path, mode, minutes string) {
	t.Helper()
	_, segments := loadArchiveFixture(t, "node-provider-ts.json.gz", 0)
	channel := liveChannel("one", "One")
	salt := strings.Repeat("s", 32)
	if path == "/selected.ts" {
		var corpus struct{ Input []byte }
		loadArchiveCorpus(t, "node-programme-filter.json.gz", &corpus)
		segments = []archiveFixtureSegment{{Input: corpus.Input}}
	}
	var origin string
	var reads atomic.Int64
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/channels":
			fmt.Fprintf(w, "#EXTM3U\n#EXTINF:-1 tvg-id='one',One\n%s%s\n", origin, path)
		case path:
			reads.Add(1)
			w.Header().Set("Content-Type", "video/mp2t")
			for _, segment := range segments {
				if _, err := w.Write(segment.Input); err != nil {
					return
				}
			}
			w.(http.Flusher).Flush()
			<-r.Context().Done()
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(upstream.Close)
	origin = upstream.URL
	env := nodeenv.Options{TV: nodeenv.TV{
		Playlist: origin + "/channels", PlaylistDefined: true, Tuners: "1", TunerOwner: "lanternd", VideoMode: mode, TimeshiftMinutes: minutes,
	}}
	f := newFixtureWith(t, env)
	if path == "/selected.ts" {
		revision := *tvProgrammeSourceRevision(channel, origin+path, []byte(salt))
		f.env.TV.ProgramSelections = fmt.Sprintf(`[{"channelId":%q,"sourceRevision":%q,"programmeId":7}]`, channel, revision)
	}
	key := newRecordingEnv(env).playlistKey
	if _, err := f.raw.Exec("INSERT INTO tv_channels (id,guide_id,name,number,age_rating,source_key) VALUES (?,?,?,1,6,?)", channel, "one", "One", key); err != nil {
		t.Fatal(err)
	}
	catalog, _ := jsjson.Marshal([][2]string{{channel, origin + path}})
	seedTVGuide(t, f, "UPDATE accounts SET age_limit=NULL WHERE id='home'",
		fmt.Sprintf("INSERT INTO settings VALUES ('tv_programme_source_salt','%x')", salt),
		"INSERT INTO settings VALUES ('tv_playback_catalog_revision','"+digestText(string(catalog))+"')")
	liveRouter(t, f, true, nil)
	first, second := startLive(t, f, channel, ownerToken), startLive(t, f, channel, ownerToken)
	if status, body := f.send(http.MethodGet, first.StreamURL+"&native=..%2Fsecret", ownerToken, ""); status != 404 || reads.Load() != 0 {
		t.Fatal(status, body, reads.Load())
	}
	type response struct {
		status int
		body   string
	}
	wait := make(chan response, 1)
	go func() {
		status, body := f.send(http.MethodGet, first.StreamURL, ownerToken, "")
		wait <- response{status, body}
	}()
	status, body := f.send(http.MethodGet, second.StreamURL, ownerToken, "")
	before := <-wait
	if status != 200 || before.status != 200 || reads.Load() != 1 {
		t.Fatal(status, body, before, reads.Load())
	}
	if path == "/selected.ts" && (!strings.Contains(body, "RESOLUTION=320x240") || strings.Contains(body, "640x360") || strings.Contains(body, "LANGUAGE=\"pt\"")) {
		t.Fatal(body)
	}
	variant := regexp.MustCompile("(?m)^/api/[^\\n]+native=stream0\\.m3u8[^\\n]*$").FindString(body)
	if variant == "" || !strings.Contains(variant, second.ID) || strings.Contains(before.body, second.ID) {
		t.Fatal(before.body, body)
	}
	status, playlist := f.send(http.MethodGet, variant, ownerToken, "")
	segment := regexp.MustCompile("(?m)^/api/[^\\n]+native=seg0-[0-9]+\\.ts[^\\n]*$").FindString(playlist)
	if status != 200 || segment == "" {
		t.Fatal(status, playlist)
	}
	if status, data := f.send(http.MethodGet, segment, ownerToken, ""); status != 200 || len(data) < 188 || len(data)%188 != 0 || data[0] != 0x47 {
		t.Fatalf("segment response = %d, %d bytes, %.60q", status, len(data), data)
	}
	if status, body := f.send(http.MethodHead, segment, ownerToken, ""); status != 200 || body != "" {
		t.Fatal(status, body)
	}
	if path == "/raw.ts" {
		req, err := http.NewRequest(http.MethodGet, f.server.URL+segment, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Cookie", "lantern_device="+ownerToken)
		req.Header.Set("Range", "bytes=1-2,4-5")
		res, err := f.server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != 200 {
			t.Fatal(res.StatusCode)
		}
	}
	if minutes != "" {
		shiftURL := "/api/tv/timeshift/" + second.ID
		until := time.Now().Add(5 * time.Second)
		for {
			status, data := f.send(http.MethodGet, shiftURL, ownerToken, "")
			if status != 200 || time.Now().After(until) {
				t.Fatal(status, data)
			}
			if strings.Contains(data, `"available":true`) {
				break
			}
			time.Sleep(25 * time.Millisecond)
		}
		status, data := f.send(http.MethodPost, shiftURL, ownerToken, `{"oldest":true}`)
		var view liveShiftViewDTO
		if status != 200 || json.Unmarshal([]byte(data), &view) != nil || view.Position != 0 {
			t.Fatal(status, data)
		}
		status, data = f.send(http.MethodGet, view.StreamURL+"&native=stream0.m3u8", ownerToken, "")
		if status != 200 || !strings.Contains(data, "#EXT-X-ENDLIST") {
			t.Fatal(status, data)
		}
		retained := regexp.MustCompile("(?m)^/api/[^\\n]+native=seg0-[0-9]+\\.ts[^\\n]*$").FindString(data)
		if status, data := f.send(http.MethodGet, retained, ownerToken, ""); status != 200 || len(data) < 188 || data[0] != 0x47 {
			t.Fatalf("retained response = %d, %d bytes, %.60q", status, len(data), data)
		}
	}
	if status, body := f.send(http.MethodDelete, "/api/tv/session/"+first.ID, ownerToken, ""); status != 200 {
		t.Fatal(status, body)
	}
	if status, body := f.send(http.MethodGet, second.StreamURL, ownerToken, ""); status != 200 {
		t.Fatal(status, body)
	}
	if status, body := f.send(http.MethodDelete, "/api/tv/session/"+second.ID, ownerToken, ""); status != 200 {
		t.Fatal(status, body)
	}
}
