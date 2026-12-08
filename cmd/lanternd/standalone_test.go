package main

import (
	"log/slog"
	"path/filepath"
	"strings"
	"testing"

	"lantern/internal/api"
	"lantern/internal/config"
	"lantern/internal/store"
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
