package routes

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
)

func TestNativeTVRefreshRetainsCatalogAndGuideAcrossProviderFailures(t *testing.T) {
	var playlistRequests atomic.Int64
	var badPlaylist, badGuide atomic.Bool
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/channels":
			playlistRequests.Add(1)
			if !badPlaylist.Load() {
				io.WriteString(w, "#EXTM3U\n#EXTINF:-1 tvg-id='family' group-title='Family',Family TV\n/live.ts")
			}
		case "/guide":
			if badGuide.Load() {
				io.WriteString(w, "<tv><programme></tv>")
				return
			}
			io.WriteString(w, `<tv><channel id="family"><display-name>Family</display-name></channel>
				<programme channel="family" start="20261118123000 +0000" stop="20261119003000 +0000">
				<title>Family show</title><new/><episode-num system="xmltv_ns">0.1.0</episode-num>
				<rating system="age"><value>6+</value></rating></programme></tv>`)
		default:
			t.Errorf("provider opened a media URL %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer provider.Close()
	env := nodeenv.Options{TV: nodeenv.TV{
		Playlist: provider.URL + "/channels", PlaylistDefined: true, Guide: provider.URL + "/guide", GuideDefined: true,
		TunerOwner: "lanternd",
	}}
	f := newFixtureWith(t, env)
	seedTVGuide(t, f, "UPDATE accounts SET age_limit=NULL WHERE id='home'")
	router, _, err := api.NewRouter(t.Context(), f.kernel, All(env), api.Selection{Groups: []string{TVRefreshGroup}})
	if err != nil || len(router.Waiting()) != 0 {
		t.Fatal(router.Waiting(), err)
	}
	f.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handler, ok := router.Claim(r)
		if !ok {
			w.WriteHeader(418)
			return
		}
		handler.ServeHTTP(w, r)
	}))
	defer f.server.Close()
	if code, _ := f.send("POST", "/api/tv/refresh", memberToken, "{}"); code != 403 || playlistRequests.Load() != 0 {
		t.Fatalf("unauthorized force refresh: %d, %d playlist opens", code, playlistRequests.Load())
	}
	if code, body := f.send("GET", "/api/tv", ownerToken, ""); code != 200 || !strings.Contains(body, "Family show") ||
		!strings.Contains(body, `"classificationRevision":"`) || !strings.Contains(body, `"format":"transport"`) {
		t.Fatalf("cold guide: %d %s", code, body)
	}
	var initial, updated, final string
	readGeneration := func(target *string) {
		t.Helper()
		if err := f.raw.QueryRow("SELECT value FROM settings WHERE key='tv_native_refresh_generation'").Scan(target); err != nil {
			t.Fatal(err)
		}
	}
	readGeneration(&initial)
	if code, _ := f.send("GET", "/api/tv", ownerToken, ""); code != 200 || playlistRequests.Load() != 1 {
		t.Fatal("successful cache did not hold", code, playlistRequests.Load())
	}
	badGuide.Store(true)
	if code, body := f.send("POST", "/api/tv/refresh", ownerToken, "{}"); code != 200 || !strings.Contains(body, tvGuideWarning) ||
		!strings.Contains(body, "Family show") {
		t.Fatalf("guide failure: %d %s", code, body)
	}
	readGeneration(&updated)
	badPlaylist.Store(true)
	if code, body := f.send("POST", "/api/tv/refresh", ownerToken, "{}"); code != 200 ||
		!strings.Contains(body, tvRefreshWarning) || !strings.Contains(body, "Family show") {
		t.Fatalf("playlist failure: %d %s", code, body)
	}
	readGeneration(&final)
	var count int
	if err := f.raw.QueryRow("SELECT COUNT(*) FROM tv_programme_episode_evidence WHERE newness='new'").Scan(&count); err != nil ||
		count != 1 || initial == updated || updated != final {
		t.Fatal(count, initial, updated, final, err)
	}
}

func TestIPTVJobChecksItsDurableLeaseAgainBeforePublishing(t *testing.T) {
	entered := make(chan struct{})
	proceed := make(chan struct{})
	var stopped atomic.Bool
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !stopped.Swap(true) {
			close(entered)
			select {
			case <-proceed:
			case <-r.Context().Done():
				return
			}
		}
		io.WriteString(w, "#EXTM3U\n#EXTINF:-1 tvg-id='family',Family TV\n/live.ts")
	}))
	defer provider.Close()
	env := nodeenv.Options{TV: nodeenv.TV{Playlist: provider.URL, PlaylistDefined: true}}
	f := newFixtureWith(t, env)
	seedTVGuide(t, f,
		`INSERT INTO settings VALUES ('automation','{"iptv":true,"actorId":"owner","revision":"config","iptvMinutes":90}')`,
		"INSERT INTO background_jobs (id,kind,target,state,signature,owner,lease_until) VALUES ('iptv-job','iptv','default','running','config','lease',9999999999999)",
	)
	g := newTVRefresh(env)
	done := make(chan error, 1)
	go func() {
		_, err := g.refreshJob(t.Context(), f.kernel, "iptv-job", "lease")
		done <- err
	}()
	select {
	case <-entered:
	case err := <-done:
		t.Fatal(err)
	case <-time.After(5 * time.Second):
		t.Fatal("provider was not contacted")
	}
	_, err := f.raw.Exec("UPDATE background_jobs SET owner='replacement' WHERE id='iptv-job'")
	close(proceed)
	if err != nil {
		t.Fatal(err)
	}
	var cancelled *api.Error
	if err := <-done; !errors.As(err, &cancelled) || cancelled.Status != 499 {
		t.Fatal(err)
	}
	var count int
	if err := f.raw.QueryRow("SELECT COUNT(*) FROM tv_channels").Scan(&count); err != nil || count != 0 {
		t.Fatal(count, err)
	}
	for _, tt := range []struct {
		raw     string
		minutes float64
	}{{"89.5", 89.5}, {"90", 90}, {"90.5", 90.5}, {`"90.5"`, 90.5}, {"[[90]]", 90}} {
		storetest.Exec(t, f.raw, "UPDATE settings SET value=json_set(value,'$.iptvMinutes',json(?)) WHERE key='automation'", tt.raw)
		result, err := g.refreshJob(t.Context(), f.kernel, "iptv-job", "replacement")
		if err != nil || result.State != "waiting" || result.DelayMS != tt.minutes*60000 {
			t.Fatalf("iptvMinutes %s: %+v, %v", tt.raw, result, err)
		}
	}
}
