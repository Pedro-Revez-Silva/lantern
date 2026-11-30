package routes

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"lantern/internal/api"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
)

func TestJellyfinPlayedMutatesOnlyScopedEpisodes(t *testing.T) {
	f, root := newScopedCompatMediaFixture(t)
	storetest.Exec(t, f.db, "INSERT INTO titles (id,name,kind,age_rating) VALUES ('show','Show','series',7)")
	storetest.Exec(t, f.db, "INSERT INTO episodes VALUES ('allowed','show',1,1,'Allowed'),('hidden','show',1,2,'Hidden')")
	addCompatMediaFile(t, f, root, "kids", "shown", "show", "allowed")
	addCompatMediaFile(t, f, root, "movies", "hidden-file", "show", "hidden")
	allowed := jellyfinTestAlias(t, f, "episode", "allowed")
	hidden := jellyfinTestAlias(t, f, "episode", "hidden")
	for _, step := range []struct {
		method, path string
		status       int
		played       string
	}{
		{"POST", "/UserPlayedItems/" + hidden, 404, ""},
		{"POST", "/UserPlayedItems/" + allowed, 200, `"Played":true`},
		{"DELETE", "/UserPlayedItems/" + allowed, 200, `"Played":false`},
	} {
		if got := f.send(step.method, step.path, jellyfinTestToken, ""); got.Code != step.status || !strings.Contains(got.Body.String(), step.played) {
			t.Fatalf("%s %s: %d %s", step.method, step.path, got.Code, got.Body.String())
		}
	}
	var count int
	if err := f.db.QueryRow("SELECT COUNT(*) FROM progress WHERE item_id='hidden'").Scan(&count); err != nil || count != 0 {
		t.Fatalf("hidden progress: %d (%v)", count, err)
	}
}

func TestJellyfinPlaybackUsesVODForStreamHLSProgressAndLogout(t *testing.T) {
	root := t.TempDir()
	films := filepath.Join(root, "movies")
	options := media.Options{Libraries: fmt.Sprintf(`[{"id":"movies","name":"Movies","kind":"movies","path":%q}]`, films),
		PlaybackCacheRoot: filepath.Join(root, "node"), NativeCacheRoot: filepath.Join(root, "go"), LiveCacheRoot: filepath.Join(root, "live")}
	f := newCompatFixtureWithMedia(t, options)
	env := nodeenv.Options{Compat: nodeenv.Compat{Defined: true, Enabled: "on", ServerID: jellyfinTestServer}, Media: options}
	router, disabled, err := api.NewRouter(t.Context(), f.kernel, All(env), api.Selection{Groups: []string{"vod", "jellyfin"}})
	if err != nil || len(disabled) != 0 {
		t.Fatalf("routes: %v %v", disabled, err)
	}
	f.router = router
	storetest.Exec(t, f.db, "INSERT INTO titles (id,name,kind,age_rating) VALUES ('film','Film','movie',7)")
	path := filepath.Join(films, "file.mp4")
	if err := os.MkdirAll(films, 0700); err != nil {
		t.Fatal(err)
	}
	original := filepath.Join(root, "original.mp4")
	realMovie(t, original)
	embedded := filepath.Join(root, "embedded.srt")
	if err := os.WriteFile(embedded, []byte("1\n00:00:01,000 --> 00:00:02,000\nEmbedded text\n"), 0600); err != nil {
		t.Fatal(err)
	}
	mux := exec.Command("ffmpeg", "-v", "error", "-i", original, "-i", embedded, "-map", "0:v", "-map", "0:a", "-map", "1:s", "-c:v", "copy", "-c:a", "copy", "-c:s", "mov_text", path)
	if out, err := mux.CombinedOutput(); err != nil {
		t.Fatalf("mux test subtitles: %v %s", err, out)
	}
	storetest.Exec(t, f.db, "INSERT INTO files (id,title_id,path,mime,library_id,duration) VALUES ('file','film',?,'video/mp4','movies',6)", path)
	storetest.Exec(t, f.db, "INSERT INTO library_sources (id,name,kind,state) VALUES ('movies','Movies','movies','ready')")
	sidecar := filepath.Join(films, "file.en.srt")
	if err := os.WriteFile(sidecar, []byte("1\n00:00:01,000 --> 00:00:02,000\n<b>Hello</b> &amp; <c.blue>world</c>\n"), 0600); err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, f.db, "INSERT INTO subtitles (id,file_id,path,language,label) VALUES ('caption','file',?,'en','English')", sidecar)
	item := jellyfinTestAlias(t, f, "movie", "film")
	type playback struct {
		PlaySessionId string
		MediaSources  []struct {
			DirectStreamUrl, TranscodingUrl string
			MediaStreams                    []struct {
				DeliveryUrl string
				IsExternal  bool
			}
		}
	}
	start := func(body string) playback {
		t.Helper()
		r := f.send("POST", "/Items/"+item+"/PlaybackInfo", jellyfinTestToken, body)
		var data playback
		if err := json.Unmarshal(r.Body.Bytes(), &data); err != nil || r.Code != 200 || len(data.MediaSources) != 1 || !nativeVODSessionID(data.PlaySessionId) {
			t.Fatalf("playback info: %d %s (%v)", r.Code, r.Body.String(), err)
		}
		return data
	}
	direct := start("{}")
	if got := f.send("HEAD", direct.MediaSources[0].DirectStreamUrl, "", ""); got.Code != 200 || got.Header().Get("Accept-Ranges") != "bytes" || got.Body.Len() != 0 {
		t.Fatalf("direct HEAD: %d %v", got.Code, got.Header())
	}
	var captionCount int
	for _, stream := range direct.MediaSources[0].MediaStreams {
		if stream.DeliveryUrl == "" {
			continue
		}
		captionCount++
		url := strings.Replace(stream.DeliveryUrl, "Stream.vtt", "Stream.js", 1)
		wantHead, wantText := 500, "Embedded text"
		if stream.IsExternal {
			wantHead, wantText = 200, "<b>Hello</b> &amp; world"
		}
		if got := f.send("GET", url, "", ""); got.Code != 200 || !strings.Contains(got.Body.String(), wantText) {
			t.Fatalf("caption events: %d %s", got.Code, got.Body.String())
		}
		if got := f.send("HEAD", url, "", ""); got.Code != wantHead || got.Body.Len() != 0 {
			t.Fatalf("caption HEAD: %d, want %d", got.Code, wantHead)
		}
	}
	if captionCount != 2 {
		t.Fatalf("published %d captions, want 2", captionCount)
	}
	if got := f.send("POST", "/Sessions/Playing/Progress", jellyfinTestToken, fmt.Sprintf(`{"PlaySessionId":%q,"PositionTicks":10000000}`, direct.PlaySessionId)); got.Code != 204 {
		t.Fatalf("progress: %d %s", got.Code, got.Body.String())
	}
	if got := f.send("GET", "/Items/"+item+"?Fields=MediaSources", jellyfinTestToken, ""); got.Code != 200 || !strings.Contains(got.Body.String(), `"PlaybackPositionTicks":10000000`) {
		t.Fatalf("resumed item: %d %s", got.Code, got.Body.String())
	}
	hls := start(`{"EnableDirectPlay":false}`)
	master := f.send("GET", hls.MediaSources[0].TranscodingUrl, "", "")
	if master.Code != 200 || !strings.Contains(master.Body.String(), "#EXT-X-STREAM-INF") {
		t.Fatalf("master: %d %s", master.Code, master.Body.String())
	}
	levelPath := ""
	for _, line := range strings.Split(master.Body.String(), "\n") {
		if strings.HasPrefix(line, "level/") {
			levelPath = line
			break
		}
	}
	base, _, _ := strings.Cut(hls.MediaSources[0].TranscodingUrl, "master.m3u8")
	level := f.send("GET", base+levelPath, "", "")
	if level.Code != 200 || !strings.Contains(level.Body.String(), "#EXT-X-ENDLIST") {
		t.Fatalf("level: %d %s", level.Code, level.Body.String())
	}
	segmentPath := ""
	for _, line := range strings.Split(level.Body.String(), "\n") {
		if strings.HasPrefix(line, "../segment/") {
			segmentPath = strings.TrimPrefix(line, "../")
			break
		}
	}
	if got := f.send("GET", base+segmentPath, "", ""); got.Code != 200 || got.Body.Len() == 0 || got.Header().Get("Content-Type") != "video/mp2t" {
		t.Fatalf("segment: %d %d bytes %v", got.Code, got.Body.Len(), got.Header())
	}
	if got := f.send("POST", "/Sessions/Logout", jellyfinTestToken, ""); got.Code != 204 {
		t.Fatalf("logout: %d %s", got.Code, got.Body.String())
	}
	if got := f.send("GET", hls.MediaSources[0].TranscodingUrl, "", ""); got.Code != 401 {
		t.Fatalf("retired resource: %d %s", got.Code, got.Body.String())
	}
}

func TestJellyfinRetiredCapabilitiesStayWithGoWhenBothGroupsAreOff(t *testing.T) {
	f := newCompatFixture(t)
	router, _, err := api.NewRouter(t.Context(), f.kernel, All(nodeenv.Options{}), api.Selection{})
	if err != nil {
		t.Fatal(err)
	}
	f.router = router
	own, foreign := newSessionID(), strings.Repeat("0", 32)
	for _, test := range []struct{ method, path, body string }{
		{"GET", "/Videos/00000000000000000000000000000000/stream?PlaySessionId=%s", ""},
		{"POST", "/Sessions/Playing/Progress", `{"PlaySessionId":"%s"}`},
		{"DELETE", "/Videos/ActiveEncodings?PlaySessionId=%s", ""},
	} {
		for _, entry := range []struct {
			id     string
			status int
		}{{own, 404}, {foreign, 418}} {
			path, body := test.path, test.body
			if body != "" {
				body = fmt.Sprintf(body, entry.id)
			} else {
				path = fmt.Sprintf(path, entry.id)
			}
			if got := f.send(test.method, path, jellyfinTestToken, body); got.Code != entry.status {
				t.Errorf("%s %s: %d, want %d", test.method, test.path, got.Code, entry.status)
			}
		}
	}
}

func newJellyfinMovieFixture(t *testing.T) (*compatFixture, *Services, string, string) {
	t.Helper()
	root := t.TempDir()
	films := filepath.Join(root, "movies")
	options := media.Options{Libraries: fmt.Sprintf(`[{"id":"movies","name":"Movies","kind":"movies","path":%q}]`, films),
		PlaybackCacheRoot: filepath.Join(root, "node"), NativeCacheRoot: filepath.Join(root, "go"), LiveCacheRoot: filepath.Join(root, "live")}
	f := newCompatFixtureWithMedia(t, options)
	env := nodeenv.Options{Compat: nodeenv.Compat{Defined: true, Enabled: "on", ServerID: jellyfinTestServer}, Media: options}
	services := NewServices(env)
	router, disabled, err := api.NewRouter(t.Context(), f.kernel, services.Routes(env), api.Selection{Groups: []string{"vod", "jellyfin"}})
	if err != nil || len(disabled) != 0 {
		t.Fatalf("routes: %v %v", disabled, err)
	}
	f.router = router
	storetest.Exec(t, f.db, "INSERT INTO titles (id,name,kind,age_rating) VALUES ('film','Film','movie',7)")
	if err := os.MkdirAll(films, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(films, "file.mp4")
	realMovie(t, path)
	storetest.Exec(t, f.db, "INSERT INTO files (id,title_id,path,mime,library_id,duration) VALUES ('file','film',?,'video/mp4','movies',6)", path)
	storetest.Exec(t, f.db, "INSERT INTO library_sources (id,name,kind,state) VALUES ('movies','Movies','movies','ready')")
	return f, services, jellyfinTestAlias(t, f, "movie", "film"), path
}

type jellyfinTestPlay struct {
	PlaySessionId string
	MediaSources  []struct{ DirectStreamUrl, TranscodingUrl string }
}

func startJellyfinMovie(t *testing.T, f *compatFixture, item, body string) jellyfinTestPlay {
	t.Helper()
	got := f.send("POST", "/Items/"+item+"/PlaybackInfo", jellyfinTestToken, body)
	var play jellyfinTestPlay
	if err := json.Unmarshal(got.Body.Bytes(), &play); got.Code != 200 || err != nil || len(play.MediaSources) != 1 || !nativeVODSessionID(play.PlaySessionId) {
		t.Fatalf("playback info: %d %s (%v)", got.Code, got.Body.String(), err)
	}
	return play
}

func TestJellyfinActiveEncodingsRetiresAnOfflineSource(t *testing.T) {
	f, services, item, _ := newJellyfinMovieFixture(t)
	play := startJellyfinMovie(t, f, item, `{"EnableDirectPlay":false}`)
	master := play.MediaSources[0].TranscodingUrl
	if master == "" {
		t.Fatal("playback did not advertise a transcode")
	}
	session := services.vod.jellyfinSession(play.PlaySessionId)
	if session == nil {
		t.Fatal("playback session missing")
	}
	storetest.Exec(t, f.db, "UPDATE files SET present=0 WHERE id='file'")
	stop := "/Videos/ActiveEncodings?PlaySessionId=" + play.PlaySessionId
	if got := f.send("DELETE", stop, "", ""); got.Code != 401 || session.owner.ctx.Err() != nil {
		t.Fatalf("unauthenticated stop: %d %s", got.Code, got.Body.String())
	}
	if got := f.send("DELETE", stop, jellyfinTestToken, ""); got.Code != 204 {
		t.Errorf("stop after file goes offline: %d %s", got.Code, got.Body.String())
	}
	if session.owner.ctx.Err() == nil {
		t.Error("stop left the VOD owner running")
	}
	storetest.Exec(t, f.db, "UPDATE files SET present=1 WHERE id='file'")
	if got := f.send("GET", master, jellyfinTestToken, ""); got.Code != 404 {
		t.Errorf("master after file comes back: %d, want 404", got.Code)
	}
}

func TestJellyfinDirectStreamAcceptsAnUnrelatedGUIDCacheTag(t *testing.T) {
	f, _, item, path := newJellyfinMovieFixture(t)
	play := startJellyfinMovie(t, f, item, "{}")
	if play.MediaSources[0].DirectStreamUrl == "" {
		t.Fatal("playback did not advertise a direct stream")
	}
	contents, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	cacheTag := strings.Repeat("0", 32)
	stream := "/Videos/" + item + "/Stream"
	for _, step := range []struct {
		name, query, token string
		status             int
	}{
		{"unrelated cache tag", "tag=" + cacheTag, jellyfinTestToken, 200},
		{"live session tag", "tag=" + strings.ToUpper(play.PlaySessionId), "", 200},
		{"unauthenticated cache tag", "tag=" + cacheTag, "", 401},
		{"explicit Node play ID", "tag=" + play.PlaySessionId + "&PlaySessionId=" + cacheTag, jellyfinTestToken, 418},
	} {
		t.Run(step.name, func(t *testing.T) {
			got := f.send("GET", stream+"?"+step.query, step.token, "")
			if got.Code != step.status {
				t.Fatalf("stream: %d, want %d", got.Code, step.status)
			}
			if got.Code == 200 && !bytes.Equal(got.Body.Bytes(), contents) {
				t.Fatalf("stream body: %d bytes, want the %d-byte source", got.Body.Len(), len(contents))
			}
		})
	}
}
