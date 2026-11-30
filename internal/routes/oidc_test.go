package routes

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/identityprovider"
	"lantern/internal/nodeenv"
)

func TestOIDCAbandonedStartRemovesPendingAttempt(t *testing.T) {
	discovery := make(chan struct{})
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(discovery)
		<-r.Context().Done()
	}))
	defer provider.Close()
	values := map[string]string{
		"LANTERN_OIDC":              "on",
		"LANTERN_OIDC_ISSUER":       provider.URL,
		"LANTERN_OIDC_CLIENT_ID":    "fixture",
		"LANTERN_OIDC_REDIRECT_URI": "http://127.0.0.1:48030" + identityprovider.CallbackPath,
	}
	env := nodeenv.Options{NativeSingleSignOn: true, SingleSignOn: identityprovider.Load(func(key string) (string, bool) {
		value, ok := values[key]
		return value, ok
	})}
	if env.SingleSignOn.Config == nil {
		t.Fatal(env.SingleSignOn.Problem)
	}
	f := newFixtureWith(t, env)
	migration, err := os.ReadFile("../store/migrations/004-first-use.sql")
	if err != nil {
		t.Fatal(err)
	}
	schemaStart := strings.Index(string(migration), "CREATE TABLE IF NOT EXISTS identity_provider_links")
	schemaEnd := strings.Index(string(migration), "CREATE TABLE IF NOT EXISTS account_setup_invitations")
	if schemaStart < 0 || schemaEnd <= schemaStart {
		t.Fatal("OIDC table definitions missing")
	}
	setupExec(t, f, string(migration[schemaStart:schemaEnd]))
	router, disabled, err := api.NewRouter(t.Context(), f.kernel, newOIDCRoutes(f.env).routes(), api.Selection{Groups: []string{OIDCGroup}})
	if err != nil || len(disabled) != 0 {
		t.Fatalf("OIDC router: %v %v", err, disabled)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	req := httptest.NewRequestWithContext(ctx, http.MethodPost, "http://lantern.test/api/auth/oidc/start", strings.NewReader(`{"purpose":"sign-in"}`))
	req.Header.Set("X-Lantern-Request", "1")
	handler, claimed := router.Claim(req)
	if !claimed {
		t.Fatal("start was not claimed")
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		handler.ServeHTTP(httptest.NewRecorder(), req)
	}()
	select {
	case <-discovery:
	case <-done:
		t.Fatal("start ended before contacting discovery")
	case <-time.After(5 * time.Second):
		t.Fatal("discovery did not receive the request")
	}
	if pending := count(t, f, "SELECT count(*) FROM identity_provider_attempts"); pending != 1 {
		t.Fatalf("stored %d pending attempts before cancellation, want one", pending)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("start did not return after cancellation")
	}
	if pending := count(t, f, "SELECT count(*) FROM identity_provider_attempts"); pending != 0 {
		t.Fatalf("abandoned start retained %d pending attempt, want none", pending)
	}
}
