package main

import (
	"log/slog"
	"strings"
	"testing"

	"lantern/internal/config"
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
