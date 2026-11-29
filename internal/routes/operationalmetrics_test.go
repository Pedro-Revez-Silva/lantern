package routes

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"lantern/internal/api"
)

func TestOperationalMetricsRequiresAnExplicitWholeGroup(t *testing.T) {
	f := newFixture(t)
	request := func(method, path, token string) *http.Request {
		r := httptest.NewRequest(method, "/api/"+path, nil)
		r.Header.Set("Origin", "http://lantern.test")
		r.Header.Set("X-Lantern-Request", "1")
		r.AddCookie(&http.Cookie{Name: "lantern_device", Value: token})
		return r
	}
	if _, claimed := f.router.Claim(request("GET", "manage/metrics", ownerToken)); claimed {
		t.Fatal("all unexpectedly selected operational metrics")
	}
	router, _, err := api.NewRouter(t.Context(), f.kernel, All(f.env), api.Selection{Groups: []string{OperationalMetricsGroup}})
	if err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		method, path, token string
		status              int
	}{
		{"GET", "manage/metrics", ownerToken, 200},
		{"GET", "manage/metrics?profile=owner", ownerToken, 400},
		{"GET", "manage/metrics", memberToken, 403},
		{"GET", "manage/metrics", "missing", 401},
		{"GET", "manage/metrics/nested", ownerToken, 404},
		{"GET", "manage/metrics//", ownerToken, 404},
		{"HEAD", "manage/metrics", ownerToken, 405},
	} {
		r := request(test.method, test.path, test.token)
		handler, ok := router.Claim(r)
		if !ok {
			t.Fatalf("no route for %s %s", test.method, test.path)
		}
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, r)
		if response.Code != test.status {
			t.Fatalf("%s %s: got %d want %d (%s)", test.method, test.path, response.Code, test.status, response.Body.String())
		}
		if test.status == 200 {
			var snapshot map[string]any
			if response.Header().Get("Cache-Control") != "private, no-store" ||
				json.Unmarshal(response.Body.Bytes(), &snapshot) != nil ||
				snapshot["scope"] != "server-process" || snapshot["live"].(map[string]any)["state"] != "not-started" {
				t.Fatal(response)
			}
		}
	}
}
