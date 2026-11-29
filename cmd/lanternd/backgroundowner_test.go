package main

import (
	"io"
	"log/slog"
	"strings"
	"testing"

	"lantern/internal/api"
	"lantern/internal/config"
	"lantern/internal/nodeenv"
	"lantern/internal/routes"
	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

func TestBackgroundSelectionMustMatchExplicitOwnership(t *testing.T) {
	chosen := api.Selection{All: true}
	if here, err := backgroundSelection(nodeenv.Options{}, chosen); here || err != nil {
		t.Fatal(here, err)
	}
	chosen.Groups = []string{routes.BackgroundWorkGroup}
	if _, err := backgroundSelection(nodeenv.Options{}, chosen); err == nil {
		t.Fatal("native group without native owner")
	}
	if _, err := backgroundSelection(nodeenv.Options{BackgroundWorkOwner: "lanternd", Demo: true}, chosen); err == nil {
		t.Fatal("native group in demo mode")
	}
	if here, err := backgroundSelection(nodeenv.Options{BackgroundWorkOwner: "lanternd"}, chosen); !here || err != nil {
		t.Fatal(here, err)
	}
}

func TestNativeBackgroundRefusesMissingHandlersBeforeServing(t *testing.T) {
	t.Setenv("LANTERN_BACKGROUND_WORK_OWNER", "lanternd")
	t.Setenv("LANTERN_DEMO", "false")
	path := storetest.NewDatabase(t)
	cfg := config.Config{
		NativeRoutes: config.NativeRoutes{Groups: []string{routes.BackgroundWorkGroup}},
		Database:     path, WriteWait: store.DefaultLimits.WriteWait, WriteQueue: store.DefaultLimits.WriteQueue,
		WriteWindow: store.DefaultFairness.Window, WriteBurst: store.DefaultFairness.BurstWrites, WriteBurstHeld: store.DefaultFairness.BurstHeld,
	}
	native, closeNative, err := nativeRoutes(t.Context(), cfg, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if closeNative != nil {
		closeNative()
	}
	if native != nil || err == nil || !strings.Contains(err.Error(), "acquire, upgrade, dvr-capture, dvr-edits, dvr-rules, dvr-episode-rules") {
		t.Fatal(native, err)
	}
	release, err := store.LockBackgroundWork(t.Context(), path)
	if err != nil {
		t.Fatal("failed startup leaked its owner lock:", err)
	}
	release()
}
