package main

import (
	"database/sql"
	"log/slog"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/config"
	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

func TestStandaloneRefusesExplicitNodeOwners(t *testing.T) {
	for _, owner := range []string{
		"LANTERN_FILE_RECORD_OWNER",
		"LANTERN_SUBTITLE_REQUEST_OWNER",
		"LANTERN_BACKGROUND_WORK_OWNER",
		"LANTERN_NOTIFICATION_DELIVERY_OWNER",
		"LANTERN_TV_TUNER_OWNER",
	} {
		t.Run(owner, func(t *testing.T) {
			cfg := backgroundTVConfig(t)
			cfg.NativeRoutes.Standalone = true
			cfg.SchemaOwner = config.SchemaOwnerGo
			t.Setenv("LANTERN_RECORDINGS_ROOT", t.TempDir())
			t.Setenv(owner, "node")
			_, closeRoutes, err := nativeRoutes(t.Context(), cfg, slog.New(slog.DiscardHandler))
			if closeRoutes != nil {
				closeRoutes()
			}
			if err == nil || !strings.Contains(err.Error(), owner) {
				t.Fatalf("want standalone startup refusal naming %s, got %v", owner, err)
			}
		})
	}
}

func TestStandaloneStartupNamesWhyPlaybackIsUnavailable(t *testing.T) {
	cfg := backgroundTVConfig(t)
	cfg.NativeRoutes.Standalone = true
	cfg.SchemaOwner = config.SchemaOwnerGo
	t.Setenv("LANTERN_RECORDINGS_ROOT", t.TempDir())
	t.Setenv("LANTERN_NATIVE_PLAYBACK_CACHE_ROOT", filepath.Join(t.TempDir(), "native"))
	start := func() (func(), error) {
		path, releaseSchema, err := store.PrepareSchema(t.Context(), filepath.Join(t.TempDir(), "standalone.sqlite"), true)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(releaseSchema)
		cfg.Database = path
		_, closeRoutes, err := nativeRoutes(t.Context(), cfg, slog.New(slog.DiscardHandler))
		return closeRoutes, err
	}
	closeFirst, err := start()
	if err != nil {
		t.Fatal(err)
	}
	defer closeFirst()
	closeSecond, err := start()
	if closeSecond != nil {
		closeSecond()
	}
	if err == nil || !strings.Contains(err.Error(), "vod is unavailable") || !strings.Contains(err.Error(), "another process holds the native playback cache lock") {
		t.Fatalf("want a startup refusal naming the held playback cache, got %v", err)
	}
}

func TestWithheldReasonNamesOnlyTheRequestedGroup(t *testing.T) {
	disabled := []api.Disabled{
		{Group: "live-tv", Reason: "the tuner lock is held"},
		{Group: "vod", Missing: []string{"media_files"}},
		{Group: "vod", Reason: "another process holds the native playback cache lock"},
	}
	for group, want := range map[string]string{
		"vod":       ": another process holds the native playback cache lock",
		"live-tv":   ": the tuner lock is held",
		"downloads": "",
	} {
		if got := withheldReason(disabled, group); got != want {
			t.Errorf("withheldReason(%q) = %q, want %q", group, got, want)
		}
	}
	if got := withheldReason(disabled[1:2], "vod"); got != "" {
		t.Errorf("a group withheld without a reason gave %q", got)
	}
}

func TestStandaloneStartupClearsRetiredSampleArtworkWithDemoDisabled(t *testing.T) {
	for _, profile := range []struct {
		name   string
		routes config.NativeRoutes
	}{
		{"all", config.NativeRoutes{All: true}},
		{"standalone", config.NativeRoutes{All: true, Standalone: true}},
	} {
		t.Run(profile.name, func(t *testing.T) {
			cfg := backgroundTVConfig(t)
			cfg.NativeRoutes = profile.routes
			cfg.Demo = false
			cfg.SchemaOwner = config.SchemaOwnerGo
			t.Setenv("LANTERN_RECORDINGS_ROOT", t.TempDir())
			t.Setenv("LANTERN_NATIVE_PLAYBACK_CACHE_ROOT", filepath.Join(t.TempDir(), "native"))
			path, releaseSchema, err := store.PrepareSchema(t.Context(), filepath.Join(t.TempDir(), "standalone.sqlite"), true)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(releaseSchema)
			raw, err := sql.Open("sqlite", path)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = raw.Close() })
			storetest.Exec(t, raw, "INSERT INTO accounts (id,username,name,password,is_admin) VALUES ('demo-household','demo','Demo','',1)")
			storetest.Exec(t, raw, "INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES ('pedro','demo-household','Alex','amber',1)")
			for _, legacy := range [][2]string{
				{"agent-327", "/art/agent-327.jpg"},
				{"tears-of-steel", "/art/tears-of-steel.jpg"},
				{"charge", "/art/charge.jpg"},
				{"wing-it", "/art/wing-it.jpg"},
			} {
				storetest.Exec(t, raw,
					"INSERT INTO titles (id,name,kind,genres,poster,backdrop,sample) VALUES (?,?,'movie','[]',?,?,1)",
					legacy[0], legacy[0], legacy[1], legacy[1],
				)
			}
			storetest.Exec(t, raw, "INSERT INTO titles (id,name,kind,genres,poster,backdrop,sample) VALUES ('sintel','Sintel','movie','[]','/art/sintel.jpg','/art/sintel.jpg',1)")
			storetest.Exec(t, raw, "INSERT INTO titles (id,name,kind,genres,poster,backdrop,sample) VALUES ('custom-title','Custom','movie','[]','/art/charge.jpg','/art/charge.jpg',0)")
			storetest.Exec(t, raw, "INSERT INTO progress (profile_id,item_id,title_id,position,duration) VALUES ('pedro','tears-of-steel','tears-of-steel',42,100)")

			cfg.Database = path
			_, closeRoutes, err := nativeRoutes(t.Context(), cfg, slog.New(slog.DiscardHandler))
			if err != nil {
				t.Fatal(err)
			}
			defer closeRoutes()

			for _, id := range []string{"agent-327", "tears-of-steel", "charge", "wing-it"} {
				var poster, backdrop string
				if err := raw.QueryRow("SELECT poster,backdrop FROM titles WHERE id=?", id).Scan(&poster, &backdrop); err != nil {
					t.Fatalf("%s missing after startup: %v", id, err)
				}
				if poster != "" || backdrop != "" {
					t.Fatalf("%s retained retired artwork with demo off: poster=%q backdrop=%q", id, poster, backdrop)
				}
			}
			var sintelPoster, customPoster string
			var pos float64
			if err := raw.QueryRow("SELECT poster FROM titles WHERE id='sintel'").Scan(&sintelPoster); err != nil || sintelPoster != "/art/sintel.jpg" {
				t.Fatalf("sintel poster = %q, %v", sintelPoster, err)
			}
			if err := raw.QueryRow("SELECT poster FROM titles WHERE id='custom-title'").Scan(&customPoster); err != nil || customPoster != "/art/charge.jpg" {
				t.Fatalf("custom poster = %q, %v", customPoster, err)
			}
			if err := raw.QueryRow("SELECT position FROM progress WHERE profile_id='pedro' AND title_id='tears-of-steel'").Scan(&pos); err != nil || pos != 42 {
				t.Fatalf("progress lost: %v, %v", pos, err)
			}
		})
	}
}

func TestNodeSchemaOwnerStartupIgnoresEmptyWALDatabaseBeforeTitlesExist(t *testing.T) {
	path := filepath.Join(t.TempDir(), "node-owned.sqlite")
	raw, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = raw.Close() })
	storetest.Exec(t, raw, "PRAGMA journal_mode=WAL")
	storetest.Exec(t, raw, "CREATE TABLE bootstrap_probe (id INTEGER PRIMARY KEY)")

	cfg := backgroundTVConfig(t)
	cfg.NativeRoutes = config.NativeRoutes{All: true}
	cfg.Demo = false
	cfg.SchemaOwner = config.SchemaOwnerNode
	cfg.Database = path
	t.Setenv("LANTERN_RECORDINGS_ROOT", t.TempDir())
	t.Setenv("LANTERN_NATIVE_PLAYBACK_CACHE_ROOT", filepath.Join(t.TempDir(), "native"))

	_, closeRoutes, err := nativeRoutes(t.Context(), cfg, slog.New(slog.DiscardHandler))
	if closeRoutes != nil {
		defer closeRoutes()
	}
	if err != nil {
		t.Fatalf("node-owned empty WAL database failed startup: %v", err)
	}
}

func TestStandaloneStartupAppliesPTPTSettings(t *testing.T) {
	cfg := backgroundTVConfig(t)
	cfg.NativeRoutes = config.NativeRoutes{All: true, Standalone: true}
	cfg.SchemaOwner = config.SchemaOwnerGo
	t.Setenv("LANTERN_RECORDINGS_ROOT", t.TempDir())
	t.Setenv("LANTERN_NATIVE_PLAYBACK_CACHE_ROOT", filepath.Join(t.TempDir(), "native"))
	t.Setenv("LANTERN_PT_PT_TITLE_EXCEPTIONS", "Harbour Lights")
	t.Setenv("LANTERN_PT_PT_INDEXER_ID", "7")
	t.Setenv("LANTERN_PT_PT_INDEXER_NAME", "Regional Dub")
	path, releaseSchema, err := store.PrepareSchema(t.Context(), filepath.Join(t.TempDir(), "standalone.sqlite"), true)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(releaseSchema)
	raw, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = raw.Close() })
	owner := strings.Repeat("a", 64)
	expires := time.Now().Add(time.Hour).UnixMilli()
	storetest.Exec(t, raw, "INSERT INTO accounts (id,username,name,password,is_admin) VALUES ('home','owner','Home','',1)")
	storetest.Exec(t, raw, "INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES ('owner','home','Owner','amber',1)")
	storetest.Exec(t, raw, "INSERT INTO devices (token,active_profile_id,expires_at) VALUES (?,'owner',?)", api.Digest(owner), expires)
	storetest.Exec(t, raw, "INSERT INTO device_accounts (device_token,account_id) VALUES (?,'home')", api.Digest(owner))
	storetest.Exec(t, raw, "INSERT INTO account_sessions (id,device_token,account_id,label,created_at,last_seen_at,expires_at) VALUES ('session',?,'home','Device',1,1,?)", api.Digest(owner), expires)
	for id, name := range map[string]string{"listed": "Harbour Lights", "other": "Moon Cafe"} {
		storetest.Exec(t, raw, "INSERT INTO titles (id,name,kind,year,age_rating,genres) VALUES (?,?,'movie',2024,14,'[]')", id, name)
	}

	cfg.Database = path
	native, closeRoutes, err := nativeRoutes(t.Context(), cfg, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	defer closeRoutes()

	signed := api.Digest(`{"mode":"auto","audio":"pt-PT","originalLanguage":"","minHeight":0,"maxHeight":null,"reasons":["A configured PT-PT title exception applies.","Only the configured PT-PT Prowlarr indexer, with explicit PT-PT release evidence."],"note":"","ptPtIndexer":[7,"regionaldub"]}`)
	for id, policy := range map[string]string{"listed": `"signature":"` + signed + `"`, "other": `"audio":"blocked"`} {
		body := callBackgroundTVRoute(t, native, owner, http.MethodGet, "/api/acquisition/"+id).Body.String()
		if !strings.Contains(body, policy) {
			t.Errorf("%s: want %s in %s", id, policy, body)
		}
	}
}
