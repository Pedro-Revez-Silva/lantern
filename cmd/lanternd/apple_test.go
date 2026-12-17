package main

import (
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"lantern/internal/origin"
	"lantern/internal/routes"
)

func TestAppleAppGroupSelectsExplicitly(t *testing.T) {
	cfg := backgroundTVConfig(t, routes.AppleAppGroup)
	cfg.PublicOrigin = origin.Origin{Scheme: "https", Host: "lantern.example.net"}
	native, closeRoutes, err := nativeRoutes(t.Context(), cfg, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	defer closeRoutes()
	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "http://lantern.test/api/apple-app/release", nil)
	request.Host = "lantern.example.net"
	handler, claimed := native.Claim(request)
	if !claimed {
		t.Fatal("explicit apple-app group did not claim its route")
	}
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusUnauthorized && recorder.Code != http.StatusNotFound {
		t.Fatalf("unexpected Apple response: %d %s", recorder.Code, recorder.Body)
	}
}
