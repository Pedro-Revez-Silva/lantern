package main

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/backgroundjobs"
	"lantern/internal/config"
	"lantern/internal/frontdoor"
	"lantern/internal/livetv"
	"lantern/internal/routes"
	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

func backgroundTVConfig(t *testing.T, groups ...string) config.Config {
	t.Helper()
	root := t.TempDir()
	for _, key := range []string{"LANTERN_BACKGROUND_WORK_OWNER", "LANTERN_FILE_RECORD_OWNER", "LANTERN_TV_TUNER_OWNER", "LANTERN_RECORDINGS_ROOT",
		"LANTERN_IPTV_TIMESHIFT_MINUTES", "LANTERN_IPTV_CATCHUP", "LANTERN_IPTV_PROGRAM_SELECTIONS", "LANTERN_IPTV_TUNER_GROUPS",
		"LANTERN_IPTV_PLAYLIST", "LANTERN_IPTV_GUIDE", "LANTERN_MEDIA_ROOT", "LANTERN_DOWNLOAD_ROOT"} {
		t.Setenv(key, "")
	}
	t.Setenv("LANTERN_DEMO", "false")
	t.Setenv("LANTERN_PLAYBACK_CACHE_ROOT", filepath.Join(root, "vod"))
	t.Setenv("LANTERN_IPTV_CACHE_ROOT", filepath.Join(root, "live"))
	path := storetest.NewDatabase(t)
	raw := storetest.Raw(t, path)
	storetest.CreateFirstUseTables(t, raw)
	bindings, err := os.ReadFile("../../internal/routes/testdata/library-scan-bindings.sql")
	if err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, raw, string(bindings))
	return config.Config{
		NativeRoutes: config.NativeRoutes{Groups: groups}, Database: path,
		WriteWait: store.DefaultLimits.WriteWait, WriteQueue: store.DefaultLimits.WriteQueue,
		WriteWindow: store.DefaultFairness.Window, WriteBurst: store.DefaultFairness.BurstWrites, WriteBurstHeld: store.DefaultFairness.BurstHeld,
	}
}

func completeTestBackground(s *routes.Services, k *api.Kernel, logger *slog.Logger) *backgroundjobs.Worker {
	worker := s.PrepareBackground(k, logger)
	handler := backgroundjobs.Handler{
		Run: func(context.Context, *backgroundjobs.Attempt) (backgroundjobs.Outcome, error) {
			panic("unexpected fixture job")
		},
		Targets:          func(*api.Background, backgroundjobs.Config) ([]backgroundjobs.Target, error) { return nil, nil },
		Check:            func(*api.Background, backgroundjobs.Job, api.Profile) error { return nil },
		CheckBeforeActor: func(*api.Background, backgroundjobs.Job) error { return nil },
	}
	worker.Handlers["acquire"], worker.Handlers["upgrade"] = handler, handler
	return worker
}

func callBackgroundTVRoute(t *testing.T, native frontdoor.Native, token, method, path string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequestWithContext(t.Context(), method, "http://lantern.test"+path, nil)
	req.Header.Set("Cookie", "lantern_device="+token)
	req.Header.Set("X-Lantern-Request", "1")
	handler, ok := native.Claim(req)
	if !ok {
		t.Fatalf("%s %s was not claimed", method, path)
	}
	res := httptest.NewRecorder()
	handler.ServeHTTP(res, req)
	if res.Code != http.StatusOK {
		t.Fatalf("%s %s: %d %s", method, path, res.Code, res.Body)
	}
	return res
}

func TestBackgroundTVSharesPublicationAndDrainsBeforeReleasingOwners(t *testing.T) {
	cfg := backgroundTVConfig(t, routes.BackgroundWorkGroup, routes.LibraryScanGroup, routes.TVPlaybackGroup, routes.TVRefreshGroup)
	t.Setenv("LANTERN_BACKGROUND_WORK_OWNER", "lanternd")
	t.Setenv("LANTERN_FILE_RECORD_OWNER", "lanternd")
	t.Setenv("LANTERN_TV_TUNER_OWNER", "lanternd")

	var playlists, guides atomic.Int64
	refreshing := make(chan struct{})
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/channels":
			if playlists.Add(1) == 2 {
				close(refreshing)
				<-r.Context().Done()
				return
			}
			io.WriteString(w, "#EXTM3U\n#EXTINF:-1 tvg-id='one',One\n/live.m3u8\n")
		case "/guide":
			guides.Add(1)
			io.WriteString(w, `<tv><channel id="one"><display-name>One</display-name></channel></tv>`)
		case "/live.m3u8":
			w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
			io.WriteString(w, "#EXTM3U\n#EXTINF:2,\nfragment.m4s\n")
		default:
			http.NotFound(w, r)
		}
	}))
	defer provider.Close()
	t.Setenv("LANTERN_IPTV_PLAYLIST", provider.URL+"/channels")
	t.Setenv("LANTERN_IPTV_GUIDE", provider.URL+"/guide")
	t.Setenv("LANTERN_IPTV_TUNERS", "1")
	raw := storetest.Raw(t, cfg.Database)
	token := strings.Repeat("a", 64)
	device := api.Digest(token)
	expires := time.Now().Add(time.Hour).UnixMilli()
	storetest.Exec(t, raw, "INSERT INTO accounts (id,username,name,password,is_admin) VALUES ('home','owner','Home','fixture',1)")
	storetest.Exec(t, raw, "INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES ('owner','home','Owner','amber',1)")
	storetest.Exec(t, raw, "INSERT INTO devices (token,active_profile_id,expires_at) VALUES (?,'owner',?)", device, expires)
	storetest.Exec(t, raw, "INSERT INTO device_accounts (device_token,account_id) VALUES (?,'home')", device)
	storetest.Exec(t, raw, "INSERT INTO account_sessions (id,device_token,account_id,label,created_at,last_seen_at,expires_at) VALUES ('session',?,'home','Fixture',0,0,?)", device, expires)
	storetest.Exec(t, raw, `INSERT INTO settings (key,value) VALUES ('automation','{"iptv":true,"actorId":"owner","revision":"fixture","iptvMinutes":5}')`)

	published := make(chan string, 1)
	draining, drained := make(chan struct{}), make(chan struct{})
	finishDrain := sync.OnceFunc(func() { close(drained) })
	var worker *backgroundjobs.Worker
	life, stop := context.WithCancel(t.Context())
	defer stop()
	native, closeRoutes, err := startNativeRoutes(life, cfg, slog.New(slog.DiscardHandler), func(s *routes.Services, k *api.Kernel, logger *slog.Logger) *backgroundjobs.Worker {
		worker = completeTestBackground(s, k, logger)
		observe := worker.Observe
		worker.Observe = func(kind string, recovered bool) func(string) {
			done := observe(kind, recovered)
			return func(outcome string) {
				done(outcome)
				if kind == "iptv" {
					published <- outcome
				}
			}
		}
		iptv := worker.Handlers["iptv"]
		run := iptv.Run
		iptv.Run = func(ctx context.Context, attempt *backgroundjobs.Attempt) (backgroundjobs.Outcome, error) {
			outcome, err := run(ctx, attempt)
			if ctx.Err() != nil {
				close(draining)
				<-drained
			}
			return outcome, err
		}
		worker.Handlers["iptv"] = iptv
		return worker
	})
	if err != nil {
		t.Fatal(err)
	}
	defer closeRoutes()
	defer finishDrain()

	select {
	case outcome := <-published:
		if outcome != "waiting" {
			t.Fatalf("scheduled refresh ended with %q", outcome)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("scheduled refresh did not publish")
	}
	var channel string
	if err := raw.QueryRow("SELECT id FROM tv_channels WHERE present=1").Scan(&channel); err != nil {
		t.Fatal(err)
	}
	res := callBackgroundTVRoute(t, native, token, http.MethodPost, "/api/tv/playback/"+channel)
	var session struct{ StreamURL string }
	if err := json.Unmarshal(res.Body.Bytes(), &session); err != nil || session.StreamURL == "" {
		t.Fatal(res.Body, err)
	}
	callBackgroundTVRoute(t, native, token, http.MethodGet, session.StreamURL)
	res = callBackgroundTVRoute(t, native, token, http.MethodGet, "/api/tv/manage")
	var management struct{ Tuners struct{ Used, Viewers int } }
	if err := json.Unmarshal(res.Body.Bytes(), &management); err != nil || management.Tuners.Used != 1 || management.Tuners.Viewers != 1 {
		t.Fatal(res.Body, err)
	}
	if playlists.Load() != 1 || guides.Load() != 1 {
		t.Fatalf("job, playback and management did not share the published guide: %d playlists, %d guides", playlists.Load(), guides.Load())
	}

	storetest.Exec(t, raw, "UPDATE background_jobs SET next_at=0 WHERE kind='iptv'")
	worker.Wake()
	select {
	case <-refreshing:
	case <-time.After(10 * time.Second):
		t.Fatal("second scheduled refresh did not reach the provider")
	}
	stop()
	select {
	case <-draining:
	case <-time.After(10 * time.Second):
		t.Fatal("scheduled refresh did not receive cancellation")
	}
	for _, claim := range []func(string) (*livetv.OwnerLock, error){livetv.ClaimOwner, livetv.ClaimGuideWriter} {
		if lock, err := claim(cfg.Database); err == nil {
			lock.Close()
			t.Fatal("TV ownership was released while a background task was still draining")
		}
	}
	read := func(b *api.Background) error {
		var revision string
		return b.QueryRow("SELECT value FROM settings WHERE key='tv_playback_catalog_revision'").Scan(&revision)
	}
	if err := worker.Kernel.BackgroundRead(t.Context(), read); err != nil {
		t.Fatal("SQLite closed before background work drained:", err)
	}
	stopped := make(chan struct{})
	go func() {
		closeRoutes()
		close(stopped)
	}()
	finishDrain()
	select {
	case <-stopped:
	case <-time.After(10 * time.Second):
		t.Fatal("native routes did not shut down after the refresh drained")
	}
	if err := worker.Kernel.BackgroundRead(t.Context(), read); err == nil {
		t.Fatal("SQLite remained open after shutdown")
	}
	for _, claim := range []func(string) (*livetv.OwnerLock, error){livetv.ClaimOwner, livetv.ClaimGuideWriter} {
		lock, err := claim(cfg.Database)
		if err != nil {
			t.Fatal("shutdown leaked TV ownership:", err)
		}
		lock.Close()
	}
	release, err := store.LockBackgroundWork(t.Context(), cfg.Database)
	if err != nil {
		t.Fatal("shutdown leaked background ownership:", err)
	}
	release()
}

func TestBackgroundTVRefusesMixedOwners(t *testing.T) {
	for _, tc := range []struct {
		name, background, files, tuner, refusal string
		groups                                  []string
		seed                                    string
		claim                                   func(string) (*livetv.OwnerLock, error)
	}{
		{name: "group with Node background owner", groups: []string{routes.BackgroundWorkGroup}, refusal: "must be selected together"},
		{name: "background owner with no group", background: "lanternd", refusal: "must be selected together"},
		{name: "file group with Node file owner", groups: []string{routes.LibraryScanGroup}, refusal: "must be selected together"},
		{name: "file owner without file group", files: "lanternd", refusal: "must be selected together"},
		{name: "worker without file owner", background: "lanternd", tuner: "lanternd",
			groups: []string{routes.BackgroundWorkGroup, routes.TVRefreshGroup},
			seed:   `INSERT INTO settings VALUES ('automation','{"library":true}')`, refusal: "settings.automation.library"},
		{name: "worker with Node tuner and guide", background: "lanternd", files: "lanternd",
			groups: []string{routes.BackgroundWorkGroup, routes.LibraryScanGroup},
			seed:   `INSERT INTO settings VALUES ('automation','{"iptv":true}')`, refusal: "settings.automation.iptv"},
		{name: "worker with Go playback and Node guide", background: "lanternd", files: "lanternd", tuner: "lanternd",
			groups: []string{routes.BackgroundWorkGroup, routes.LibraryScanGroup, routes.TVPlaybackGroup},
			seed:   "INSERT INTO background_jobs (id,kind,target,state) VALUES ('fixture','iptv','default','waiting')", refusal: "outstanding background_jobs"},
		{name: "native guide with scheduled Node IPTV", tuner: "lanternd", groups: []string{routes.TVRefreshGroup},
			seed: `INSERT INTO settings VALUES ('automation','{"iptv":true}')`, refusal: "scheduled or pending jobs"},
		{name: "native guide with pending Node IPTV", tuner: "lanternd", groups: []string{routes.TVRefreshGroup},
			seed: "INSERT INTO background_jobs (id,kind,target,state) VALUES ('fixture','iptv','default','waiting')", refusal: "scheduled or pending jobs"},
		{name: "native playback with scheduled Node IPTV", tuner: "lanternd", groups: []string{routes.TVPlaybackGroup},
			seed: `INSERT INTO settings VALUES ('automation','{"iptv":true}')`},
		{name: "native guide with a competing tuner owner", tuner: "lanternd", groups: []string{routes.TVRefreshGroup},
			claim: livetv.ClaimOwner, refusal: "holds the live TV tuner lock"},
		{name: "native guide with a competing guide writer", tuner: "lanternd", groups: []string{routes.TVRefreshGroup},
			claim: livetv.ClaimGuideWriter, refusal: "holds the TV guide writer lock"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := backgroundTVConfig(t, tc.groups...)
			t.Setenv("LANTERN_BACKGROUND_WORK_OWNER", tc.background)
			t.Setenv("LANTERN_FILE_RECORD_OWNER", tc.files)
			t.Setenv("LANTERN_TV_TUNER_OWNER", tc.tuner)
			if tc.seed != "" {
				storetest.Exec(t, storetest.Raw(t, cfg.Database), tc.seed)
			}
			if tc.claim != nil {
				lock, err := tc.claim(cfg.Database)
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(lock.Close)
			}
			native, closeRoutes, err := startNativeRoutes(t.Context(), cfg, slog.New(slog.DiscardHandler), completeTestBackground)
			if closeRoutes != nil {
				defer closeRoutes()
			}
			if tc.refusal == "" {
				if native == nil || err != nil {
					t.Fatal(native, err)
				}
				return
			}
			if native != nil || closeRoutes != nil || err == nil || !strings.Contains(err.Error(), tc.refusal) {
				t.Fatalf("wanted startup refusal %q, got %v", tc.refusal, err)
			}
		})
	}
}

func TestDVRStartupRecoversPendingCaptureWithEitherBackgroundOwner(t *testing.T) {
	for _, background := range []bool{false, true} {
		name := "independent DVR owner"
		if background {
			name = "native background worker"
		}
		t.Run(name, func(t *testing.T) {
			groups := []string{routes.TVRefreshGroup}
			if background {
				groups = append(groups, routes.BackgroundWorkGroup, routes.LibraryScanGroup)
			}
			cfg := backgroundTVConfig(t, groups...)
			t.Setenv("LANTERN_TV_TUNER_OWNER", "lanternd")
			t.Setenv("LANTERN_RECORDINGS_ROOT", t.TempDir())
			if background {
				t.Setenv("LANTERN_BACKGROUND_WORK_OWNER", "lanternd")
				t.Setenv("LANTERN_FILE_RECORD_OWNER", "lanternd")
			}
			raw := storetest.Raw(t, cfg.Database)
			storetest.Exec(t, raw, "INSERT INTO accounts (id,username,name,password) VALUES ('home','owner','Home','fixture')")
			storetest.Exec(t, raw, "INSERT INTO profiles (id,account_id,name,avatar) VALUES ('owner','home','Owner','amber')")
			storetest.Exec(t, raw, "INSERT INTO tv_channels (id,guide_id,name,number) VALUES ('channel','guide','Fixture',1)")
			storetest.Exec(t, raw, `INSERT INTO dvr_recordings (id,profile_id,channel_id,title,source_key,starts_at,ends_at,
				created_at,updated_at,state,lease_owner,lease_until) VALUES ('capture','owner','channel','Fixture','fixture',1,2,1,1,'recording','old-owner',?)`,
				time.Now().Add(time.Minute).UnixMilli())

			logger := slog.New(slog.DiscardHandler)
			assertRefused := func(message string) {
				t.Helper()
				native, closeRoutes, err := startNativeRoutes(t.Context(), cfg, logger, completeTestBackground)
				if closeRoutes != nil {
					closeRoutes()
				}
				if native != nil || err == nil || !strings.Contains(err.Error(), message) {
					t.Fatalf("wanted startup refusal %q, got %v", message, err)
				}
			}
			assertRefused("recording storage requires explicit dvr-hls-capture")
			t.Setenv("LANTERN_RECORDINGS_ROOT", "")
			assertRefused("pending recordings requires explicit dvr-hls-capture")
			t.Setenv("LANTERN_RECORDINGS_ROOT", t.TempDir())
			cfg.NativeRoutes.Groups = append(cfg.NativeRoutes.Groups, routes.DVRCaptureGroup)
			native, closeRoutes, err := startNativeRoutes(t.Context(), cfg, logger, completeTestBackground)
			if err != nil || native == nil {
				t.Fatal(native, err)
			}
			defer closeRoutes()

			deadline := time.NewTimer(5 * time.Second)
			defer deadline.Stop()
			poll := time.NewTicker(10 * time.Millisecond)
			defer poll.Stop()
			for {
				var state string
				var lease *string
				if err := raw.QueryRow("SELECT state,lease_owner FROM dvr_recordings WHERE id='capture'").Scan(&state, &lease); err != nil {
					t.Fatal(err)
				}
				if state == "failed" && lease == nil {
					break
				}
				select {
				case <-poll.C:
				case <-deadline.C:
					t.Fatal("capture timer did not settle the expired recording", state, lease)
				}
			}
		})
	}
}
