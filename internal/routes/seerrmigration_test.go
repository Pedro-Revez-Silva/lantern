package routes

import (
	"net/http"
	"os"
	"strings"
	"testing"

	"lantern/internal/api"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
)

func TestSeerrRefusedPersonDecisionPreservesActiveReview(t *testing.T) {
	const instance = "01234567-abcd-efab-cdef-012345678900"
	configured := nodeenv.SeerrImport{URL: "http://127.0.0.1/seerr", Instance: instance, APIKey: newID()}
	env := nodeenv.Options{Standalone: true, SeerrImport: configured}
	f := newFixtureWith(t, env)
	migrations, err := os.ReadFile("../store/migrations/004-first-use.sql")
	if err != nil {
		t.Fatal(err)
	}
	schema := string(migrations)
	migrationSQL := schema[strings.Index(schema, "CREATE TABLE IF NOT EXISTS seerr_migrations ("):strings.Index(schema, "CREATE TABLE IF NOT EXISTS seerr_watch_later_ownership (")]
	identitySQL := schema[strings.Index(schema, "CREATE TABLE IF NOT EXISTS external_identities ("):strings.Index(schema, "CREATE TABLE IF NOT EXISTS jellyfin_migrations (")]
	storetest.Exec(t, f.raw, identitySQL+migrationSQL)
	storetest.Exec(t, f.raw, "UPDATE accounts SET age_limit=NULL WHERE id='home'")
	_, original := arrSeerrConfiguration(configured)
	id := strings.Repeat("a", 32)
	storetest.Exec(t, f.raw, `INSERT INTO seerr_migrations
		(id,state,active,instance_id,config_revision,server_name,created_by,created_at,updated_at)
		VALUES (?,'review',1,?,?,'Fixture','owner',?,?)`, id, instance, original.revision, now-1, now-1)
	storetest.Exec(t, f.raw, `INSERT INTO seerr_migration_users
		(migration_id,source_user_id,name,kind,fingerprint) VALUES (?,'1','Viewer','unknown','fixture')`, id)
	routerFor := func(options nodeenv.Options) *api.Router {
		t.Helper()
		h := newSeerrRoutes(newArrRoutes(options))
		router, disabled, err := api.NewRouter(t.Context(), f.kernel, h.migrationRoutes(), api.Selection{Groups: []string{SeerrGroup}})
		if err != nil || len(disabled) != 0 {
			t.Fatal(err, disabled)
		}
		return router
	}
	changed := env
	changed.SeerrImport.URL += "/other"
	router := routerFor(changed)
	path := "/api/" + seerrMigrationPath + "/" + id
	const decision = `{"decision":{"kind":"skip"}}`
	refused := metadataCall(t, router, http.MethodPost, path+"/users/1", ownerToken, decision, 409)
	if arrText(refused, "error") != watchStale {
		t.Fatalf("refusal = %s", seerrJSON(refused))
	}
	view := metadataCall(t, router, http.MethodGet, path, ownerToken, "", 200)
	var active int
	if err := f.raw.QueryRow("SELECT active FROM seerr_migrations WHERE id=?", id).Scan(&active); err != nil ||
		arrText(view, "state") != "review" || active != 1 {
		t.Fatalf("review after refused write = %s", seerrJSON(view))
	}
	metadataCall(t, routerFor(env), http.MethodPost, path+"/users/1", ownerToken, decision, 200)
}
