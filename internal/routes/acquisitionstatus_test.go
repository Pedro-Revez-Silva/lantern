package routes

import (
	"net/http"
	"slices"
	"testing"

	"lantern/internal/api"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
	"lantern/internal/vod"
)

func statusRouter(t *testing.T, f *fixture) *api.Router {
	t.Helper()
	router, disabled, err := api.NewRouter(t.Context(), f.kernel, All(f.env), api.Selection{All: true, Groups: []string{OperatorStatusGroup}})
	disabled = slices.DeleteFunc(disabled, func(group api.Disabled) bool { return group.NotReady != "" })
	if err != nil || len(disabled) != 0 {
		t.Fatal(err, disabled)
	}
	return router
}

func TestAcquisitionStatusIncludesConfiguredArrRoutes(t *testing.T) {
	for _, tc := range []struct{ app, table, kind string }{
		{"radarr", "arr_routes", "movie"},
		{"sonarr", "arr_series_routes", "series"},
	} {
		t.Run(tc.app, func(t *testing.T) {
			env := nodeenv.Options{ArrTargets: `[{"id":"` + tc.app + `","app":"` + tc.app + `","url":"http://127.0.0.1:7878","apiKeyFile":"/example/arr.key"}]`}
			f := newFixtureWith(t, env)
			body := metadataCall(t, f.router, http.MethodGet, "/api/bootstrap", ownerToken, "", 200)
			if got := vod.Optional(body, "acquisition"); got != false {
				t.Fatalf("initial bootstrap acquisition = %v", got)
			}
			storetest.Exec(t, f.raw, "CREATE TABLE "+tc.table+" (kind TEXT, tier TEXT, target_id TEXT)")
			storetest.Exec(t, f.raw, "INSERT INTO "+tc.table+" VALUES (?,'standard',?)", tc.kind, tc.app)
			body = metadataCall(t, f.router, http.MethodGet, "/api/bootstrap", ownerToken, "", 200)
			if got := vod.Optional(body, "acquisition"); got != true {
				t.Fatalf("bootstrap acquisition = %v", got)
			}
			library := metadataCall(t, f.router, http.MethodGet, "/api/library/status", ownerToken, "", 200)
			if got := vod.Optional(library, "acquisition"); got != "configured" {
				t.Fatalf("library status acquisition = %v", got)
			}
			router := statusRouter(t, f)
			status := metadataCall(t, router, http.MethodGet, "/api/manage/status", ownerToken, "", 200)
			if got := vod.Optional(vod.Optional(status, "sources"), "acquisition"); got != true {
				t.Fatalf("overview acquisition = %v", got)
			}
			storetest.Exec(t, f.raw, "UPDATE "+tc.table+" SET target_id='missing'")
			body = metadataCall(t, f.router, http.MethodGet, "/api/bootstrap", ownerToken, "", 200)
			if got := vod.Optional(body, "acquisition"); got != false {
				t.Fatalf("unconfigured target bootstrap acquisition = %v", got)
			}
			library = metadataCall(t, f.router, http.MethodGet, "/api/library/status", ownerToken, "", 200)
			if got := vod.Optional(library, "acquisition"); got != "not-configured" {
				t.Fatalf("unconfigured library status acquisition = %v", got)
			}
			status = metadataCall(t, router, http.MethodGet, "/api/manage/status", ownerToken, "", 200)
			if got := vod.Optional(vod.Optional(status, "sources"), "acquisition"); got != false {
				t.Fatalf("unconfigured target overview acquisition = %v", got)
			}
		})
	}
}

func TestLibraryScanStatusIncludesConfiguredArrRoutes(t *testing.T) {
	env := nodeenv.Options{
		FileRecordOwner: "lanternd",
		ArrTargets:      `[{"id":"radarr","app":"radarr","url":"http://127.0.0.1:7878","apiKeyFile":"/example/arr.key"}]`,
	}
	f := newFixtureWith(t, env)
	storetest.Exec(t, f.raw, "CREATE TABLE arr_routes (kind TEXT, tier TEXT, target_id TEXT)")
	storetest.Exec(t, f.raw, "INSERT INTO arr_routes VALUES ('movie','standard','radarr')")
	var status []api.Route
	for _, route := range libraryScanRoutes(f.env, nil) {
		if route.Path == "library/status" {
			status = append(status, route)
		}
	}
	router, disabled, err := api.NewRouter(t.Context(), f.kernel, status, api.Selection{Groups: []string{LibraryScanGroup}})
	if err != nil || len(disabled) != 0 {
		t.Fatal(err, disabled)
	}
	body := metadataCall(t, router, http.MethodGet, "/api/library/status", ownerToken, "", 200)
	if got := vod.Optional(body, "acquisition"); got != "configured" {
		t.Fatalf("library scan status acquisition = %v", got)
	}
}

func TestAcquisitionStatusStaysClosedWithoutNativeAcquisitionInStandalone(t *testing.T) {
	targets := `[{"id":"radarr","app":"radarr","url":"http://127.0.0.1:7878","apiKeyFile":"/example/arr.key"}]`
	for _, native := range []bool{false, true} {
		env := nodeenv.Options{Standalone: true, NativeAcquisition: native, ArrTargets: targets}
		f := newFixtureWith(t, env)
		storetest.Exec(t, f.raw, "CREATE TABLE arr_routes (kind TEXT, tier TEXT, target_id TEXT)")
		storetest.Exec(t, f.raw, "INSERT INTO arr_routes VALUES ('movie','standard','radarr')")
		body := metadataCall(t, f.router, http.MethodGet, "/api/bootstrap", ownerToken, "", 200)
		if got, want := vod.Optional(body, "acquisition"), native; got != want {
			t.Fatalf("standalone native=%v bootstrap acquisition = %v", native, got)
		}
	}
}
