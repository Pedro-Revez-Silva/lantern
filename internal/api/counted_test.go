package api

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"lantern/internal/store"
)

func familyRoutes() []Route {
	bucket := &Count{Key: func(r *Request) string { return "family:" + r.Device }, Limit: 3}
	return []Route{
		{Group: "family", Method: http.MethodPost, Path: "native", Handle: func(r *Request) (Response, error) {
			if err := r.RateLimit(bucket.Key(r), bucket.Limit); err != nil {
				return Response{}, err
			}
			return JSON("native"), nil
		}},
		{Group: "family", Method: http.MethodPost, Path: "elsewhere/*", Where: func(path string) bool {
			return strings.Contains(path, "/counted/") && !strings.HasSuffix(path, "/skip")
		}, Count: bucket},
	}
}

type proxied struct {
	hits   int
	bodies []string
}

func claimOrProxy(t *testing.T, router *Router, proxy *proxied, method, path, body string, headers map[string]string) (int, string) {
	t.Helper()
	request := httptest.NewRequest(method, "http://lantern.test"+path, strings.NewReader(body))
	for name, value := range headers {
		request.Header.Set(name, value)
	}
	recorder := httptest.NewRecorder()
	handler, ok := router.Claim(request)
	if !ok {
		proxy.hits++
		raw, _ := io.ReadAll(request.Body)
		proxy.bodies = append(proxy.bodies, string(raw))
		return 0, ""
	}
	handler.ServeHTTP(recorder, request)
	return recorder.Code, recorder.Body.String()
}

func TestCountedRoutesShareTheFamilyBucketAndProxyUntouched(t *testing.T) {
	f := newFixture(t)
	router, _, err := NewRouter(t.Context(), f.kernel, familyRoutes(), Selection{All: true})
	if err != nil {
		t.Fatal(err)
	}
	var proxy proxied
	signed := map[string]string{"X-Lantern-Request": "1", "Cookie": signedIn(cookieToken)}
	if status, _ := claimOrProxy(t, router, &proxy, "POST", "/api/elsewhere/x/counted/y", `{"keep":"me"}`, signed); status != 0 || proxy.bodies[0] != `{"keep":"me"}` {
		t.Fatalf("a counted route was answered (%d) or its body changed: %q", status, proxy.bodies)
	}
	if status, body := claimOrProxy(t, router, &proxy, "POST", "/api/native", "", signed); status != 200 || body != `"native"` {
		t.Fatalf("native %d %s", status, body)
	}
	for _, path := range []string{"/api/elsewhere/x/skip", "/api/elsewhere/other", "/api/elsewhere/x/counted/y/skip"} {
		claimOrProxy(t, router, &proxy, "POST", path, "", signed)
	}
	refused := []struct {
		headers map[string]string
		status  int
	}{
		{map[string]string{"Cookie": signedIn(cookieToken)}, 403},
		{map[string]string{"X-Lantern-Request": "1"}, 401},
		{map[string]string{"X-Lantern-Request": "1", "Cookie": signedIn(choosyToken)}, 401},
		{map[string]string{"X-Lantern-Request": "1", "Cookie": signedIn(cookieToken), "X-Lantern-Profile": member}, 409},
	}
	for _, tc := range refused {
		if status, _ := claimOrProxy(t, router, &proxy, "POST", "/api/elsewhere/x/counted/y", "", tc.headers); status != tc.status {
			t.Fatalf("a request refused before counting was answered %d, want %d", status, tc.status)
		}
	}
	if status, _ := claimOrProxy(t, router, &proxy, "POST", "/api/elsewhere/x/counted/y", "", signed); status != 0 {
		t.Fatalf("the third request of the family was answered %d", status)
	}
	status, body := claimOrProxy(t, router, &proxy, "POST", "/api/elsewhere/x/counted/y", `{"never":"sent"}`, signed)
	if status != 429 || body != errorJSON(MessageTooManyAttempts) {
		t.Fatalf("the fourth request got %d %s", status, body)
	}
	if status, _ := claimOrProxy(t, router, &proxy, "POST", "/api/native", "", signed); status != 429 {
		t.Fatalf("the native route ignored the counted requests: %d", status)
	}
	if proxy.hits != 5 {
		t.Fatalf("%d requests reached Node, want 5", proxy.hits)
	}
	f.now.Add(60001)
	if status, _ := claimOrProxy(t, router, &proxy, "POST", "/api/elsewhere/x/counted/y", "", signed); status != 0 {
		t.Fatalf("the bucket did not recover after its window: %d", status)
	}
}

func TestCountingStopsWhenTheGroupIsHandedBack(t *testing.T) {
	f := newFixture(t)
	router, _, err := NewRouter(t.Context(), f.kernel, append(probeRoutes(), familyRoutes()...), Selection{Groups: []string{"probe"}})
	if err != nil {
		t.Fatal(err)
	}
	var proxy proxied
	signed := map[string]string{"X-Lantern-Request": "1", "Cookie": signedIn(cookieToken)}
	for range 6 {
		if status, _ := claimOrProxy(t, router, &proxy, "POST", "/api/elsewhere/x/counted/y", "", signed); status != 0 {
			t.Fatalf("a handed-back family still counted: %d", status)
		}
	}
	if f.kernel.limits.size() != 0 {
		t.Fatal("a bucket was created for a handed-back family")
	}
}

func TestAWaitingFamilyKeepsItsCountWhenItGoesNative(t *testing.T) {
	f := newFixture(t)
	routes := familyRoutes()
	ready := false
	routes[0].Ready = func(context.Context, store.Querier) (bool, error) { return ready, nil }
	count := *routes[1].Count
	count.Before = func(r *Request) error {
		_, err := r.ReadJSON()
		return err
	}
	routes[0].ProxyCount = &count
	router, _, err := NewRouter(t.Context(), f.kernel, routes, Selection{All: true})
	if err != nil {
		t.Fatal(err)
	}
	var proxy proxied
	headers := map[string]string{"X-Lantern-Request": "1", "Cookie": signedIn(cookieToken)}
	if status, _ := claimOrProxy(t, router, &proxy, "POST", "/api/native", "{", headers); status != 400 {
		t.Fatalf("invalid body while waiting returned %d, want 400", status)
	}
	for range 3 {
		const raw = `{"keep":"me"}`
		if status, _ := claimOrProxy(t, router, &proxy, "POST", "/api/native", raw, headers); status != 0 || proxy.bodies[proxy.hits-1] != raw {
			t.Fatalf("request while waiting returned %d or did not preserve the body (%q)", status, proxy.bodies)
		}
	}
	ready = true
	if status, _ := claimOrProxy(t, router, &proxy, "POST", "/api/native", "", headers); status != 429 {
		t.Fatalf("native admission forgot counts from while the route was waiting: %d", status)
	}
}

func TestInspectedRoutesHandRequestsToNodeWithTheirBody(t *testing.T) {
	f := newFixture(t)
	inspect := func(r *Request) (bool, error) {
		if _, err := r.ReadJSON(); err != nil {
			return false, err
		}
		return strings.Contains(string(r.body), "node"), nil
	}
	echo := func(r *Request) (Response, error) {
		value, err := r.ReadJSON()
		if err != nil {
			return Response{}, err
		}
		return JSON(value), nil
	}
	router, _, err := NewRouter(t.Context(), f.kernel, []Route{{Group: "inspected", Method: http.MethodPost, Path: "inspected", Access: SessionAccess, Inspect: inspect, Handle: echo}}, Selection{All: true})
	if err != nil {
		t.Fatal(err)
	}
	var proxy proxied
	marked := map[string]string{"X-Lantern-Request": "1"}
	if status, body := claimOrProxy(t, router, &proxy, "POST", "/api/inspected", `{"to":"go"}`, marked); status != 200 || body != `{"to":"go"}` {
		t.Fatalf("native continuation %d %s", status, body)
	}
	if status, _ := claimOrProxy(t, router, &proxy, "POST", "/api/inspected", `{"to":"node"}`, marked); status != 0 || proxy.bodies[0] != `{"to":"node"}` {
		t.Fatalf("handed to Node %d, body %q", status, proxy.bodies)
	}
	if status, body := claimOrProxy(t, router, &proxy, "POST", "/api/inspected", `{"to":"node"}`, nil); status != 403 || body != errorJSON(MessageNotFromLantern) {
		t.Fatalf("an unmarked request was not refused first: %d %s", status, body)
	}
	if status, body := claimOrProxy(t, router, &proxy, "POST", "/api/inspected", `{`, marked); status != 400 || body != errorJSON(MessageInvalidFields) {
		t.Fatalf("a malformed body %d %s", status, body)
	}
}

func TestReadinessTransitionsAreLoggedOnce(t *testing.T) {
	f := newFixture(t)
	var logs bytes.Buffer
	f.kernel.logger = slog.New(slog.NewTextHandler(&logs, nil))
	ready := false
	routes := []Route{{Group: "gated", Method: http.MethodGet, Path: "gated", Access: OpenAccess, ReadyReason: "waiting for something", Ready: func(context.Context, store.Querier) (bool, error) { return ready, nil }, Handle: func(*Request) (Response, error) { return JSON("native"), nil }}}
	router, disabled, err := NewRouter(t.Context(), f.kernel, routes, Selection{All: true})
	if err != nil || len(disabled) != 1 || disabled[0].Reason != "waiting for something" || !disabled[0].Waiting {
		t.Fatalf("start: %v %+v", err, disabled)
	}
	claims := func() bool {
		request := httptest.NewRequest(http.MethodGet, "http://lantern.test/api/gated", nil)
		_, ok := router.Claim(request)
		return ok
	}
	claims()
	claims()
	ready = true
	claims()
	claims()
	ready = false
	claims()
	claims()
	if got := strings.Count(logs.String(), "route group native again"); got != 1 {
		t.Fatalf("%d native transitions logged:\n%s", got, logs.String())
	}
	if got := strings.Count(logs.String(), "reason=\"waiting for something\""); got != 1 {
		t.Fatalf("%d proxied transitions logged:\n%s", got, logs.String())
	}
}
