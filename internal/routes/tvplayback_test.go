package routes

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/livetv"
	"lantern/internal/nodeenv"
)

func liveChannel(guide, name string) string {
	return "tv-" + digestText(guide + ":" + name)[:24]
}

func liveRouter(t *testing.T, f *fixture, selected bool, served func(*http.Request)) *liveRegistry {
	t.Helper()
	refresh := newTVRefresh(f.env)
	var routes []api.Route
	selection := api.Selection{All: !selected}
	if selected {
		lock, err := livetv.ClaimOwner(f.store.Path())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(lock.Close)
		routes = refresh.newPlayback(lock).routes()
		selection.Groups = []string{TVPlaybackGroup}
	} else {
		routes = refresh.newPlayback(nil).routes()
	}
	router, disabled, err := api.NewRouter(t.Context(), f.kernel, routes, selection)
	if err != nil || slices.Contains(router.Enabled(), TVPlaybackGroup) != selected {
		t.Fatal(err, disabled)
	}
	f.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handler, ok := router.Claim(r)
		if !ok {
			w.WriteHeader(http.StatusTeapot)
			return
		}
		if served != nil {
			defer served(r)
		}
		handler.ServeHTTP(w, r)
	}))
	t.Cleanup(f.server.Close)
	return refresh.tuners
}

func startLive(t *testing.T, f *fixture, channel, device string) liveLeaseDTO {
	t.Helper()
	status, raw := f.send(http.MethodPost, "/api/tv/playback/"+channel, device, "")
	var session liveLeaseDTO
	if status != 200 || json.Unmarshal([]byte(raw), &session) != nil || !nativeVODSessionID(session.ID) ||
		session.ChannelID != channel || session.Lease != 45 {
		t.Fatalf("open = %d %s", status, raw)
	}
	return session
}

func TestTVPlaybackOwnsLeasesAndFMP4ProviderLinks(t *testing.T) {
	const chunk = "provider fragment"
	var upstream string
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/channels":
			io.WriteString(w, "#EXTM3U\n#EXTINF:-1 tvg-id='one',One\n"+upstream+"/root.m3u8\n#EXTINF:-1 tvg-id='two',Two\n"+upstream+"/root.m3u8")
		case "/root.m3u8":
			w.Header().Set("Content-Type", playlistType)
			io.WriteString(w, "#EXTM3U\r\n#EXT-X-STREAM-INF:BANDWIDTH=32000,RESOLUTION=320x240\r\nchild/media.m3u8\r\n")
		case "/child/media.m3u8":
			w.Header().Set("Content-Type", playlistType)
			io.WriteString(w, "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:2,\nfrag.m4s\n")
		case "/child/frag.m4s":
			w.Header().Set("Content-Type", "video/mp4")
			if r.Header.Get("Range") == "bytes=0-7" {
				w.Header().Set("Content-Range", "bytes 0-7/17")
				w.Header().Set("Content-Length", "8")
				w.WriteHeader(http.StatusPartialContent)
				io.WriteString(w, chunk[:8])
			} else {
				io.WriteString(w, chunk)
			}
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(provider.Close)
	upstream = provider.URL
	env := nodeenv.Options{TV: nodeenv.TV{Playlist: upstream + "/channels", PlaylistDefined: true, Tuners: "1", TunerOwner: "lanternd"}}
	var clock atomic.Int64
	clock.Store(now)
	f := newFixtureWithClock(t, env, func() time.Time { return time.UnixMilli(clock.Load()) })
	one, two := liveChannel("one", "One"), liveChannel("two", "Two")
	key := newRecordingEnv(env).playlistKey
	for i, channel := range []string{one, two} {
		if _, err := f.raw.Exec("INSERT INTO tv_channels (id,guide_id,name,number,age_rating,source_key) VALUES (?,?,?, ?,6,?)",
			channel, channel, channel, i+1, key); err != nil {
			t.Fatal(err)
		}
	}
	pairs := [][2]string{{one, upstream + "/root.m3u8"}, {two, upstream + "/root.m3u8"}}
	slices.SortFunc(pairs, func(a, b [2]string) int { return strings.Compare(a[0], b[0]) })
	catalog, _ := jsjson.Marshal(pairs)
	seedTVGuide(t, f, "INSERT INTO settings VALUES ('tv_playback_catalog_revision','"+digestText(string(catalog))+"')")
	fragmentSettled := make(chan struct{})
	liveRouter(t, f, true, func(r *http.Request) {
		if r.Header.Get("Range") == "bytes=0-7" {
			close(fragmentSettled)
		}
	})

	session := startLive(t, f, one, ownerToken)
	second := startLive(t, f, one, memberToken)
	if session.Timeshift.Available || session.Timeshift.Reason == nil || *session.Timeshift.Reason != "off" || second.ID == session.ID {
		t.Fatal(session, second)
	}
	status, body := f.send(http.MethodPost, "/api/tv/playback/"+two, ownerToken, "")
	if status != 409 || !strings.Contains(body, "All live TV tuners are busy.") {
		t.Fatal(status, body)
	}
	status, manifest := f.send(http.MethodGet, session.StreamURL+"&cap=240", ownerToken, "")
	if status != 200 || strings.Contains(manifest, upstream) || strings.Contains(manifest, "\r") {
		t.Fatal(status, manifest)
	}
	child := strings.Split(manifest, "\n")[2]
	status, playlist := f.send(http.MethodGet, child, ownerToken, "")
	lines := strings.Split(playlist, "\n")
	if status != 200 || len(lines) != 5 || !strings.HasPrefix(lines[1], "#EXT-X-MAP:URI=\"/api/tv/stream/") ||
		strings.Contains(playlist, "m4s") {
		t.Fatal(status, playlist)
	}
	req, err := http.NewRequest(http.MethodGet, f.server.URL+lines[3], nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Cookie", "lantern_device="+ownerToken)
	req.Header.Set("Range", "bytes=0-7")
	res, err := f.server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	data, err := io.ReadAll(res.Body)
	res.Body.Close()
	if err != nil || res.StatusCode != 206 || string(data) != chunk[:8] ||
		res.Header.Get("Content-Range") != "bytes 0-7/17" {
		t.Fatal(res.Status, res.Header, string(data), err)
	}
	status, body = f.send(http.MethodPost, "/api/tv/session/"+session.ID, memberToken, "")
	if status != 403 || !strings.Contains(body, liveWrongViewer) {
		t.Fatal(status, body)
	}
	status, _ = f.send(http.MethodDelete, "/api/tv/session/"+session.ID, ownerToken, "")
	if status != 200 {
		t.Fatal("stop", status)
	}
	status, _ = f.send(http.MethodGet, session.StreamURL, ownerToken, "")
	if status != 410 {
		t.Fatal("stopped stream", status)
	}
	status, _ = f.send(http.MethodGet, second.StreamURL, memberToken, "")
	if status != 200 {
		t.Fatal("other viewer", status)
	}
	select {
	case <-fragmentSettled:
	case <-time.After(10 * time.Second):
		t.Fatal("the provider fragment handler did not settle")
	}
	clock.Add(45_001)
	_ = startLive(t, f, two, ownerToken)
	status, _ = f.send(http.MethodGet, "/api/tv/timeshift/"+second.ID, memberToken, "")
	if status != 410 {
		t.Fatal("expired status", status)
	}
}

func TestTVPlaybackKeepsNativeIDsWithGroupDisabled(t *testing.T) {
	f := newFixture(t)
	liveRouter(t, f, false, nil)
	id := newSessionID()
	for _, check := range []struct {
		method, path string
		status       int
	}{
		{http.MethodPost, "/api/tv/session/" + id + "/extra", 410},
		{http.MethodGet, "/api/tv/timeshift/" + id, 410},
		{http.MethodGet, "/api/tv/stream/fixture?session=" + id, 410},
		{http.MethodOptions, "/api/tv/stream/fixture?session=" + id, 204},
		{http.MethodGet, "/api/tv/stream/?session=" + id, 404},
		{http.MethodGet, "/api/tv/stream/fixture?session=" + strings.Repeat("f", 32) + "&session=" + id, 410},
		{http.MethodGet, "/api/tv/stream/fixture?session=" + strings.Repeat("f", 32), 418},
		{http.MethodPost, "/api/tv/playback/fixture", 418},
	} {
		if status, body := f.send(check.method, check.path, ownerToken, ""); status != check.status {
			t.Fatal(check, status, body)
		}
	}
}

func TestLivePlaybackSharesNativeGuideCatalogAndTunerBudget(t *testing.T) {
	var playlists atomic.Int64
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/channels":
			playlists.Add(1)
			io.WriteString(w, "#EXTM3U\n#EXTINF:-1 tvg-id='one',One\n/one.m3u8\n#EXTINF:-1 tvg-id='two',Two\n/two.m3u8")
		case "/one.m3u8", "/two.m3u8":
			w.Header().Set("Content-Type", playlistType)
			io.WriteString(w, "#EXTM3U\n#EXTINF:2,\nfragment.m4s\n")
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(provider.Close)
	env := nodeenv.Options{TV: nodeenv.TV{
		Playlist: provider.URL + "/channels", PlaylistDefined: true, Tuners: "2", TunerOwner: "lanternd",
		TunerGroups: `[{"id":"fixture","name":"Provider","tuners":1,"origins":["` + provider.URL + `"]}]`,
	}}
	f := newFixtureWith(t, env)
	seedTVGuide(t, f, "UPDATE accounts SET age_limit=NULL WHERE id='home'")
	lock, err := livetv.ClaimOwner(f.store.Path())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(lock.Close)
	services := NewServices(env)
	services.SetTVTunerOwner(lock)
	router, disabled, err := api.NewRouter(t.Context(), f.kernel, services.Routes(env), api.Selection{
		Groups: []string{TVPlaybackGroup, TVRefreshGroup},
	})
	if err != nil || !slices.Equal(router.Enabled(), []string{TVRefreshGroup, TVPlaybackGroup}) {
		t.Fatal(disabled, err)
	}
	f.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handler, ok := router.Claim(r)
		if !ok {
			w.WriteHeader(http.StatusTeapot)
			return
		}
		handler.ServeHTTP(w, r)
	}))
	t.Cleanup(f.server.Close)

	one, two := liveChannel("one", "One"), liveChannel("two", "Two")
	session := startLive(t, f, one, ownerToken)
	other := startLive(t, f, one, ownerToken)
	status, body := f.send(http.MethodPost, "/api/tv/playback/"+two, ownerToken, "")
	if status != 409 || !strings.Contains(body, "tuners for this channel’s provider are busy") {
		t.Fatal(status, body)
	}
	status, body = f.send(http.MethodGet, "/api/tv/manage", ownerToken, "")
	var management tvManagementDTO
	if err := json.Unmarshal([]byte(body), &management); status != 200 || err != nil ||
		management.Tuners.Used != 1 || management.Tuners.Viewers != 2 ||
		len(management.Tuners.Groups.Groups) != 1 || management.Tuners.Groups.Groups[0].Used != 1 {
		t.Fatal(status, body, err)
	}
	if status, body := f.send(http.MethodGet, session.StreamURL, ownerToken, ""); status != 200 || !strings.Contains(body, "#EXTM3U") {
		t.Fatal(status, body)
	}
	if playlists.Load() != 1 {
		t.Fatalf("playback and management fetched %d playlists", playlists.Load())
	}
	for _, id := range []string{session.ID, other.ID} {
		if status, body := f.send(http.MethodDelete, "/api/tv/session/"+id, ownerToken, ""); status != 200 {
			t.Fatal(status, body)
		}
	}
	_ = startLive(t, f, two, ownerToken)
}
