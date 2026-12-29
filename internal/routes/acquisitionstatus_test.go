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

type arrStatusRoute struct {
	table, kind, targetID, revision string
}

func arrStatusRevision(t *testing.T, targetsJSON, targetID string) string {
	t.Helper()
	targets, _ := arrTargetConfiguration(targetsJSON)
	for _, target := range targets {
		if target.id == targetID {
			return target.revision
		}
	}
	t.Fatalf("missing configured target %s", targetID)
	return ""
}

func arrStatusFixture(t *testing.T, targets string, rows ...arrStatusRoute) *fixture {
	t.Helper()
	env := nodeenv.Options{ArrTargets: targets}
	f := newFixtureWith(t, env)
	created := map[string]bool{}
	for _, row := range rows {
		if !created[row.table] {
			storetest.Exec(t, f.raw, "CREATE TABLE "+row.table+" (kind TEXT, tier TEXT, target_id TEXT, config_revision TEXT)")
			created[row.table] = true
		}
		storetest.Exec(t, f.raw, "INSERT INTO "+row.table+" (kind,tier,target_id,config_revision) VALUES (?,'standard',?,?)", row.kind, row.targetID, row.revision)
	}
	return f
}

func assertBootstrapAcquisition(t *testing.T, f *fixture, want bool) {
	t.Helper()
	body := metadataCall(t, f.router, http.MethodGet, "/api/bootstrap", ownerToken, "", 200)
	if got := vod.Optional(body, "acquisition"); got != want {
		t.Fatalf("bootstrap acquisition = %v, want %v", got, want)
	}
}

func assertConnectedAcquisition(t *testing.T, f *fixture, want bool) {
	t.Helper()
	assertBootstrapAcquisition(t, f, want)
	library := metadataCall(t, f.router, http.MethodGet, "/api/library/status", ownerToken, "", 200)
	wantLibrary := "not-configured"
	if want {
		wantLibrary = "configured"
	}
	if got := vod.Optional(library, "acquisition"); got != wantLibrary {
		t.Fatalf("library status acquisition = %v, want %v", got, wantLibrary)
	}
	status := metadataCall(t, statusRouter(t, f), http.MethodGet, "/api/manage/status", ownerToken, "", 200)
	if got := vod.Optional(vod.Optional(status, "sources"), "acquisition"); got != want {
		t.Fatalf("overview acquisition = %v, want %v", got, want)
	}
}

func TestAcquisitionStatusIncludesConfiguredArrRoutes(t *testing.T) {
	for _, tc := range []struct{ app, table, kind string }{
		{"radarr", "arr_routes", "movie"},
		{"sonarr", "arr_series_routes", "series"},
	} {
		t.Run(tc.app, func(t *testing.T) {
			targets := `[{"id":"` + tc.app + `","app":"` + tc.app + `","url":"http://127.0.0.1:7878","apiKeyFile":"/example/arr.key"}]`
			revision := arrStatusRevision(t, targets, tc.app)
			f := arrStatusFixture(t, targets)
			assertConnectedAcquisition(t, f, false)
			storetest.Exec(t, f.raw, "CREATE TABLE "+tc.table+" (kind TEXT, tier TEXT, target_id TEXT, config_revision TEXT)")
			storetest.Exec(t, f.raw, "INSERT INTO "+tc.table+" VALUES (?,'standard',?,?)", tc.kind, tc.app, revision)
			assertConnectedAcquisition(t, f, true)
			storetest.Exec(t, f.raw, "UPDATE "+tc.table+" SET target_id='missing'")
			assertConnectedAcquisition(t, f, false)
		})
	}
}

func TestAcquisitionStatusRejectsDriftedArrTargets(t *testing.T) {
	type appCase struct{ app, other, table, kind, url string }
	for _, tc := range []appCase{
		{"radarr", "sonarr", "arr_routes", "movie", "http://127.0.0.1:7878/"},
		{"sonarr", "radarr", "arr_series_routes", "series", "http://127.0.0.1:7879/"},
	} {
		target := func(app, url string) string {
			return `[{"id":"` + tc.app + `","app":"` + app + `","url":"` + url + `","apiKeyFile":"/example/arr.key"}]`
		}
		t.Run(tc.app+"/app drift", func(t *testing.T) {
			targets := target(tc.other, tc.url)
			revision := arrStatusRevision(t, targets, tc.app)
			f := arrStatusFixture(t, targets, arrStatusRoute{tc.table, tc.kind, tc.app, revision})
			assertConnectedAcquisition(t, f, false)
		})
		t.Run(tc.app+"/url drift", func(t *testing.T) {
			oldTargets := target(tc.app, tc.url)
			revision := arrStatusRevision(t, oldTargets, tc.app)
			f := arrStatusFixture(t, target(tc.app, "http://127.0.0.1:7979/"), arrStatusRoute{tc.table, tc.kind, tc.app, revision})
			assertConnectedAcquisition(t, f, false)
		})
		t.Run(tc.app+"/config revision drift", func(t *testing.T) {
			targets := target(tc.app, tc.url)
			f := arrStatusFixture(t, targets, arrStatusRoute{tc.table, tc.kind, tc.app, "stale"})
			assertConnectedAcquisition(t, f, false)
		})
		t.Run(tc.app+"/duplicate target id", func(t *testing.T) {
			targets := `[{"id":"` + tc.app + `","app":"` + tc.app + `","url":"` + tc.url + `","apiKeyFile":"/example/arr.key"},{"id":"` + tc.app + `","app":"` + tc.app + `","url":"http://127.0.0.1:7979/","apiKeyFile":"/example/arr.key"}]`
			revision := arrStatusRevision(t, targets, tc.app)
			f := arrStatusFixture(t, targets, arrStatusRoute{tc.table, tc.kind, tc.app, revision})
			assertConnectedAcquisition(t, f, false)
		})
	}
}

func TestAcquisitionStatusSkipsStaleArrRouteForValidOther(t *testing.T) {
	targets := `[{"id":"radarr","app":"radarr","url":"http://127.0.0.1:7878/","apiKeyFile":"/example/arr.key"},{"id":"sonarr","app":"sonarr","url":"http://127.0.0.1:7879/","apiKeyFile":"/example/arr.key"}]`
	radarrRevision := arrStatusRevision(t, targets, "radarr")
	sonarrRevision := arrStatusRevision(t, targets, "sonarr")
	f := arrStatusFixture(t, targets,
		arrStatusRoute{"arr_routes", "movie", "radarr", radarrRevision},
		arrStatusRoute{"arr_series_routes", "series", "sonarr", sonarrRevision},
	)
	storetest.Exec(t, f.raw, "UPDATE arr_routes SET config_revision='stale'")
	assertConnectedAcquisition(t, f, true)
	storetest.Exec(t, f.raw, "UPDATE arr_series_routes SET config_revision='stale'")
	assertConnectedAcquisition(t, f, false)
	storetest.Exec(t, f.raw, "UPDATE arr_routes SET config_revision=?", radarrRevision)
	assertConnectedAcquisition(t, f, true)
}

func TestLibraryScanStatusIncludesConfiguredArrRoutes(t *testing.T) {
	targets := `[{"id":"radarr","app":"radarr","url":"http://127.0.0.1:7878","apiKeyFile":"/example/arr.key"}]`
	env := nodeenv.Options{FileRecordOwner: "lanternd", ArrTargets: targets}
	f := newFixtureWith(t, env)
	storetest.Exec(t, f.raw, "CREATE TABLE arr_routes (kind TEXT, tier TEXT, target_id TEXT, config_revision TEXT)")
	storetest.Exec(t, f.raw, "INSERT INTO arr_routes VALUES ('movie','standard','radarr',?)", arrStatusRevision(t, targets, "radarr"))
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
	revision := arrStatusRevision(t, targets, "radarr")
	for _, native := range []bool{false, true} {
		env := nodeenv.Options{Standalone: true, NativeAcquisition: native, ArrTargets: targets}
		f := newFixtureWith(t, env)
		storetest.Exec(t, f.raw, "CREATE TABLE arr_routes (kind TEXT, tier TEXT, target_id TEXT, config_revision TEXT)")
		storetest.Exec(t, f.raw, "INSERT INTO arr_routes VALUES ('movie','standard','radarr',?)", revision)
		body := metadataCall(t, f.router, http.MethodGet, "/api/bootstrap", ownerToken, "", 200)
		if got, want := vod.Optional(body, "acquisition"), native; got != want {
			t.Fatalf("standalone native=%v bootstrap acquisition = %v", native, got)
		}
	}
}
