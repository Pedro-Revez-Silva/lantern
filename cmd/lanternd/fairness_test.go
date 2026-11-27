package main

import (
	"testing"
	"time"

	"lantern/internal/config"
	"lantern/internal/store"
)

func TestTheConfiguredWriteFairnessDefaultsAreTheStoreDefaults(t *testing.T) {
	cfg, err := config.Load(func(string) string { return "" })
	if err != nil {
		t.Fatal(err)
	}
	got := store.Fairness{Window: cfg.WriteWindow, BurstWrites: cfg.WriteBurst, BurstHeld: cfg.WriteBurstHeld}
	if got != store.DefaultFairness || got.Window != 25*time.Millisecond {
		t.Fatalf("configuration defaults %+v, store defaults %+v", got, store.DefaultFairness)
	}
}
