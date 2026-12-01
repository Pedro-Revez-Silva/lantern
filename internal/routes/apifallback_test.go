package routes

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"lantern/internal/api"
	"lantern/internal/nodeenv"
)

func TestStandaloneAPIFallbackAnswersWithoutACompleteSelection(t *testing.T) {
	f := newFixtureWith(t, nodeenv.Options{Standalone: true})
	respond := func(*api.Request) (api.Response, error) { return api.JSON("native"), nil }
	routes := []api.Route{
		APIFallbackRoute(),
		{Group: "unavailable", Method: http.MethodGet, Path: "withheld", Withheld: "fixture unavailable", Handle: respond},
		{Group: "unavailable", Method: http.MethodGet, Path: "overlap", Withheld: "fixture unavailable", Handle: respond},
		{Group: "native", Method: "*", Path: "overlap", Handle: respond},
		{Group: "omitted", Method: http.MethodGet, Path: "other", Handle: respond},
	}
	router, _, err := api.NewRouter(t.Context(), f.kernel, routes, api.Selection{Groups: []string{APIFallbackGroup, "unavailable", "native"}})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		method, path, cookie, body string
		status                     int
	}{
		{"GET", "withheld", "", `{"error":"Sign in to continue."}`, 401},
		{"GET", "withheld", ownerToken, `{"error":"This operation is unavailable in the server's current configuration.","code":"native-route-unavailable"}`, 503},
		{"GET", "overlap", ownerToken, `"native"`, 200},
		{"GET", "other", ownerToken, `{"error":"Unknown endpoint."}`, 404},
		{"PUT", "overlap", ownerToken, `{"error":"Only HTML requests are supported here"}`, 406},
		{"GET", "tv/manage/missing", memberToken, `{"error":"This action requires the household owner."}`, 403},
		{"GET", "tv/manage/missing", ownerToken, `{"error":"Unknown endpoint."}`, 404},
		{"GET", "manage/media-lifecycle/missing", memberToken, `{"error":"Library recovery actions require an unrestricted native server administrator."}`, 403},
		{"GET", "manage/library-retention/missing", memberToken, `{"error":"Library retention requires an unrestricted native server administrator."}`, 403},
		{"GET", "manage/library-retention/status", ownerToken, `{"error":"Library retention requires an unrestricted native server administrator."}`, 403},
		{"GET", "manage/arr/setup", ownerToken, `{"error":"Lantern with Node is required for Radarr and Sonarr setup.","code":"standalone-feature-unavailable"}`, 501},
		{"GET", "manage/arr/typo", ownerToken, `{"error":"Unknown endpoint."}`, 404},
		{"GET", "manage/acquisition-upgrades/%74itles/film", ownerToken, `{"error":"Lantern with Node is required for automatic upgrades.","code":"standalone-feature-unavailable"}`, 501},
		{"GET", "manage/acquisition-upgrades/titles%2Ffilm", ownerToken, `{"error":"Unknown upgrade endpoint."}`, 404},
		{"HEAD", "manage/jellyfin-migration", ownerToken, "", 405},
	} {
		request := httptest.NewRequest(tc.method, "/api/"+tc.path, nil)
		request.Header.Set("Cookie", "lantern_device="+tc.cookie)
		handler, claimed := router.Claim(request)
		if !claimed {
			t.Fatalf("%s %s not claimed", tc.method, tc.path)
		}
		reply := httptest.NewRecorder()
		handler.ServeHTTP(reply, request)
		expect(t, reply.Code, reply.Body.String(), tc.status, tc.body)
	}
}

func TestAPIFallbackRequiresEveryGroupAndOnlyAnswersAfterNativeClaims(t *testing.T) {
	f := newFixture(t)
	explicit := api.Route{Group: "experimental", Path: "probe", Method: http.MethodGet, Access: api.OpenAccess,
		NotReady: "experimental", Handle: func(*api.Request) (api.Response, error) { return api.JSON("native probe"), nil }}
	routes := []api.Route{APIFallbackRoute(), explicit}
	missing := api.Selection{All: true, Groups: []string{APIFallbackGroup}}
	if _, _, err := api.NewRouter(t.Context(), f.kernel, routes, missing); err == nil || !strings.Contains(err.Error(), "experimental") {
		t.Fatalf("fallback enabled without experimental: %v", err)
	}
	selection := api.Selection{All: true, Groups: []string{APIFallbackGroup, explicit.Group}}
	routes[1].Withheld = "fixture unavailable"
	if _, _, err := api.NewRouter(t.Context(), f.kernel, routes, selection); err == nil || !strings.Contains(err.Error(), "fixture unavailable") {
		t.Fatalf("fallback started with an unavailable group: %v", err)
	}
	routes[1].Withheld = ""
	router, _, err := api.NewRouter(t.Context(), f.kernel, routes, selection)
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		method, path, cookie, marker, origin, profile, authorization string
		status                                                       int
		body                                                         string
		cors                                                         bool
	}{
		{"GET", "/api/probe", "", "", "", "", "", 200, `"native probe"`, false},
		{"GET", "/api", "", "", "", "", "", 401, `{"error":"Sign in to continue."}`, false},
		{"GET", "/API/unknown", ownerToken, "", "", "", "", 404, `{"error":"Unknown endpoint."}`, false},
		{"POST", "/api/unknown", "", "", "", "", "", 403, `{"error":"This request must originate from Lantern."}`, false},
		{"POST", "/api/unknown", "", "1", "https://elsewhere.invalid", "", "", 403, `{"error":"Cross-origin requests are not allowed."}`, false},
		{"POST", "/api/auth/unknown", "", "1", "", "", "", 404, `{"error":"Unknown endpoint."}`, false},
		{"GET", "/api/auth/unknown", ownerToken, "", "", "", "LanternDevice invalid", 403, `{"error":"Manage TV sign-ins from household settings."}`, true},
		{"GET", "/api/auth/oidc/unknown", "", "", "", "", "", 404, `{"error":"Single sign-on is not enabled on this server."}`, false},
		{"GET", "/api/auth/setup", "", "", "", "", "", 405, `{"error":"Use POST."}`, false},
		{"GET", "/api/unknown", ownerToken, "", "", "member", "", 409, `{"error":"The active profile changed. Choose your profile again."}`, false},
		{"GET", "/api/media-versions/probe/unknown", ownerToken, "", "", "", "", 404, `{"error":"Unknown version endpoint."}`, false},
		{"OPTIONS", "/api/unknown", "", "", "", "", "", 204, "", true},
		{"OPTIONS", "/api/%FF", "", "", "", "", "", 400, "Invalid URL", false},
		{"HEAD", "/api/%C0%AF", "", "", "", "", "", 400, "", false},
		{"HEAD", "/api/unknown", ownerToken, "", "", "", "", 404, "", false},
		{"PUT", "/api/unknown", "", "", "", "", "", 406, `{"error":"Only HTML requests are supported here"}`, false},
	}
	for _, c := range cases {
		request := httptest.NewRequest(c.method, c.path, nil)
		request.Header.Set("Cookie", "lantern_device="+c.cookie)
		request.Header.Set("X-Lantern-Request", c.marker)
		request.Header.Set("Origin", c.origin)
		request.Header.Set("X-Lantern-Profile", c.profile)
		request.Header.Set("Authorization", c.authorization)
		request.Header.Set("Accept", "application/json")
		handler, claimed := router.Claim(request)
		if !claimed {
			t.Fatalf("%s %s not claimed", c.method, c.path)
		}
		reply := httptest.NewRecorder()
		handler.ServeHTTP(reply, request)
		if reply.Code != c.status || reply.Body.String() != c.body || (reply.Header().Get("Access-Control-Allow-Origin") == "*") != c.cors {
			t.Errorf("%s %s: got %d %q %v", c.method, c.path, reply.Code, reply.Body.String(), reply.Header())
		}
	}
}
