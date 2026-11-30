package main

import (
	"log/slog"
	"net/url"
	"strings"
	"testing"
)

func TestDeliveryOwnerRequiresAnAvailableNativeWorker(t *testing.T) {
	cfg := backgroundTVConfig(t, "preferences")
	cfg.Upstream = &url.URL{Scheme: "http", Host: "127.0.0.1:49100"}
	t.Setenv("LANTERN_NOTIFICATION_DELIVERY_OWNER", "lanternd")
	native, cleanup, err := nativeRoutes(t.Context(), cfg, slog.New(slog.DiscardHandler))
	if cleanup != nil {
		defer cleanup()
	}
	if err == nil || !strings.Contains(err.Error(), "notification") {
		t.Fatalf("native routes started with no delivery worker: router present %v, error %v", native != nil, err)
	}
}

func TestOnlyOneNativeDeliveryWorkerCanOwnTheDatabase(t *testing.T) {
	cfg := backgroundTVConfig(t, "notification-delivery")
	cfg.Upstream = &url.URL{Scheme: "http", Host: "127.0.0.1:49100"}
	t.Setenv("LANTERN_NOTIFICATION_DELIVERY_OWNER", "lanternd")
	log := slog.New(slog.DiscardHandler)
	_, cleanup, err := nativeRoutes(t.Context(), cfg, log)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(cleanup)
	native, secondCleanup, err := nativeRoutes(t.Context(), cfg, log)
	if secondCleanup != nil {
		defer secondCleanup()
	}
	if err == nil || !strings.Contains(err.Error(), "notification") {
		t.Fatalf("second startup accepted the same delivery owner: router present %v, error %v", native != nil, err)
	}

	cleanup()
	_, restarted, err := nativeRoutes(t.Context(), cfg, log)
	if err != nil {
		t.Fatalf("delivery ownership was not released: %v", err)
	}
	restarted()
}
