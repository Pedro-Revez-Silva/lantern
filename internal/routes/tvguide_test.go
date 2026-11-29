package routes

import (
	"encoding/json"
	"net"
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
	"lantern/internal/nodeenv"
)

func tvSocketFixture(t *testing.T, serve http.HandlerFunc) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "tv-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	path := filepath.Join(dir, "guide.sock")
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0600); err != nil {
		listener.Close()
		t.Fatal(err)
	}
	server := &http.Server{Handler: serve}
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		server.Serve(listener)
	}()
	t.Cleanup(func() {
		server.Close()
		<-finished
	})
	return path
}

func useTVGuideRouter(t *testing.T, f *fixture) {
	t.Helper()
	router, disabled, err := api.NewRouter(t.Context(), f.kernel, All(f.env), api.Selection{Groups: []string{"tv-guide"}})
	if err != nil || !slices.Contains(router.Enabled(), "tv-guide") {
		t.Fatal(err, disabled)
	}
	f.router = router
	f.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if handler, native := router.Claim(r); native {
			handler.ServeHTTP(w, r)
			return
		}
		w.WriteHeader(http.StatusTeapot)
	}))
	t.Cleanup(f.server.Close)
}

func seedTVGuide(t *testing.T, f *fixture, statements ...string) {
	t.Helper()
	for _, statement := range statements {
		if _, err := f.raw.Exec(statement); err != nil {
			t.Fatal(err, statement)
		}
	}
}

func TestTVGuideReads(t *testing.T) {
	generation := "8cce83368aab4dcabd152be4e6d83ac8"
	accountOwner := api.Digest(ownerToken)
	clock := time.Date(2026, 11, 29, 17, 0, 0, 0, time.UTC)
	env := nodeenv.Options{TV: nodeenv.TV{Playlist: "fixture.m3u", PlaylistDefined: true, Guide: "fixture.xml", GuideDefined: true}}
	keys := newRecordingEnv(env)
	var calls atomic.Int64
	env.TV.GuideSocket = tvSocketFixture(t, func(w http.ResponseWriter, req *http.Request) {
		calls.Add(1)
		owner := req.URL.Query().Get("device") == accountOwner
		if owner && req.URL.Query().Get("profile") != "owner" || !owner && req.URL.Query().Get("profile") != "member" {
			t.Error("bridge did not receive the admitted profile")
		}
		json.NewEncoder(w).Encode(tvGuideSnapshot{
			Version: 1, Configured: true, PlaylistKey: keys.playlistKey, GuideKey: keys.guideKey,
			Generation: &generation, Administrator: owner,
			Channels: map[string]tvGuideFeed{"family": {Available: true, Format: "transport", Revision: "reviewed"}},
		})
	})
	f := newFixtureWith(t, env)
	f.kernel.Close()
	f.kernel = api.NewKernel(api.Options{Store: f.store, Clock: func() time.Time { return clock }})
	t.Cleanup(f.kernel.Close)
	seedTVGuide(t, f,
		"UPDATE devices SET expires_at=9999999999999",
		"UPDATE account_sessions SET expires_at=9999999999999",
		"INSERT INTO settings VALUES ('tv_native_refresh_generation','"+generation+"')",
		"INSERT INTO settings VALUES ('tv_guide_source','"+keys.guideKey+"')",
		"INSERT INTO settings VALUES ('tv_updated_at','2026-11-29T16:00:00.000Z')",
		"INSERT INTO tv_channels (id,guide_id,name,number,age_rating,source_key,channel_group) VALUES ('family','provider-id','Family',1,6,'"+keys.playlistKey+"','Family')",
		"INSERT INTO tv_channels (id,guide_id,name,number,age_rating,source_key,channel_group) VALUES ('private','provider-private','Private',2,18,'"+keys.playlistKey+"','Private')",
		"INSERT INTO tv_guide_channels (id,name) VALUES ('guide-id','Guide')",
		"INSERT INTO tv_channel_mapping VALUES ('family','"+keys.guideKey+"','manual','guide-id')",
		"INSERT INTO tv_favorites VALUES ('member','family')",
		"INSERT INTO tv_programmes (id,channel_id,title,description,starts_at,ends_at) VALUES ('family-now','family','Family now','All ages','2026-11-29T16:00:00.000Z','2026-11-29T18:00:00.000Z')",
		"INSERT INTO tv_programmes (id,channel_id,title,description,starts_at,ends_at) VALUES ('hidden','family','Hidden title','Hidden description','2026-11-29T16:30:00.000Z','2026-11-29T18:30:00.000Z')",
		`INSERT INTO tv_programme_ratings VALUES ('hidden','[{"system":"age","value":"18+"}]')`,
	)
	useTVGuideRouter(t, f)
	if len(f.router.Waiting()) != 0 {
		t.Fatal(f.router.Waiting())
	}
	status, body := f.send(http.MethodGet, "/api/tv?limit=2&limit=1&favorite=true&q=FAMILY", memberToken, "")
	if status != 200 || !strings.Contains(body, `"guideStatus":"matched"`) ||
		!strings.Contains(body, `"serverTime":"2026-11-29T17:00:00.000Z"`) ||
		!strings.Contains(body, `"programmes":[],"now":{"id":"hidden","title":"Restricted programme"`) ||
		!strings.Contains(body, `"playbackAllowed":false,"accessChangeAt":"2026-11-29T18:00:00.000Z"`) ||
		strings.Contains(body, "Hidden") || strings.Contains(body, "Private") || strings.Contains(body, "classificationRevision") {
		t.Fatalf("list = %d %s", status, body)
	}
	status, body = f.send(http.MethodGet, "/api/tv/channel/family/extra", ownerToken, "")
	if status != 200 || !strings.Contains(body, `"classificationRevision":"reviewed"`) ||
		!strings.Contains(body, `"available":true`) || !strings.Contains(body, `"format":"transport"`) ||
		!strings.Contains(body, "Family now") || strings.Contains(body, "provider-id") {
		t.Fatalf("detail = %d %s", status, body)
	}
	if status, _ := f.send(http.MethodGet, "/api/tv/channel/private", memberToken, ""); status != 404 {
		t.Fatalf("invisible channel = %d", status)
	}
	seedTVGuide(t, f, "UPDATE settings SET value='other' WHERE key='tv_native_refresh_generation'")
	if status, _ := f.send(http.MethodGet, "/api/tv", memberToken, ""); status != 418 {
		t.Fatalf("mismatched generation = %d", status)
	}
	seedTVGuide(t, f, "UPDATE settings SET value='"+generation+"' WHERE key='tv_native_refresh_generation'")
	if status, _ := f.send(http.MethodGet, "/api/tv?at=November+29+2026", memberToken, ""); status != 418 {
		t.Fatalf("legacy date = %d", status)
	}
	if err := os.Chmod(env.TV.GuideSocket, 0660); err != nil {
		t.Fatal(err)
	}
	if status, _ := f.send(http.MethodGet, "/api/tv", memberToken, ""); status != 418 {
		t.Fatalf("untrusted socket = %d", status)
	}
	if got := calls.Load(); got != 5 {
		t.Fatalf("bridge calls = %d", got)
	}
}
