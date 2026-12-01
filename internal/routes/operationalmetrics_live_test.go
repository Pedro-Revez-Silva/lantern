package routes

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/livetv"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
)

func TestOperationalMetricsReportsAnOccupiedNativeTuner(t *testing.T) {
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "#EXTM3U\n#EXTINF:-1 tvg-id='one',One\n/live.m3u8\n")
	}))
	t.Cleanup(provider.Close)
	env := nodeenv.Options{Standalone: true, TV: nodeenv.TV{Playlist: provider.URL + "/channels",
		PlaylistDefined: true, Tuners: "1", TunerOwner: "lanternd"}}
	f := newFixtureWith(t, env)
	services := NewServices(env)
	lock, err := livetv.ClaimOwner(f.store.Path())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(lock.Close)
	services.SetTVTunerOwner(lock)
	router, disabled, err := api.NewRouter(t.Context(), f.kernel, services.Routes(env),
		api.Selection{Groups: []string{TVPlaybackGroup, OperationalMetricsGroup}})
	if err != nil || len(disabled) != 0 {
		t.Fatal(err, disabled)
	}
	entry := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handler, ok := router.Claim(r)
		if !ok {
			w.WriteHeader(418)
			return
		}
		handler.ServeHTTP(w, r)
	})
	channel := liveChannel("one", "One")
	playlist := provider.URL + "/live.m3u8"
	catalog, err := jsjson.Marshal([][2]string{{channel, playlist}})
	if err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, f.raw, "INSERT INTO tv_channels (id,guide_id,name,number,age_rating,source_key) VALUES (?,'one','One',1,6,?)", channel, newRecordingEnv(env).playlistKey)
	storetest.Exec(t, f.raw, "INSERT INTO settings VALUES ('tv_playback_catalog_revision',?)", digestText(string(catalog)))
	resp := recorderVOD(entry, "POST", "/api/tv/playback/"+channel, ownerToken, "")
	if resp.Code != http.StatusOK {
		t.Fatalf("admit viewer: %d %s", resp.Code, resp.Body)
	}
	if slots := len(services.live.viewers.tunerSnapshot(f.kernel.Now()).slots); slots != 1 {
		t.Fatalf("native tuner registry has %d slots, want 1", slots)
	}
	resp = recorderVOD(entry, "GET", "/api/manage/metrics", ownerToken, "")
	var metrics struct {
		Live struct {
			State                                string
			TunersUsed, TunerLimit, ViewerLeases int
			Transports                           map[string]int
		}
	}
	if resp.Code != http.StatusOK {
		t.Fatalf("metrics: %d %s", resp.Code, resp.Body)
	}
	if err := json.NewDecoder(resp.Body).Decode(&metrics); err != nil {
		t.Fatal(err)
	}
	if metrics.Live.State != "active" || metrics.Live.TunersUsed != 1 || metrics.Live.TunerLimit != 1 ||
		metrics.Live.ViewerLeases != 1 || metrics.Live.Transports["awaiting"] != 1 {
		t.Fatalf("active viewer and tuner omitted from metrics: %+v", metrics.Live)
	}
}
