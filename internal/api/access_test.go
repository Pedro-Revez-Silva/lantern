package api

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"lantern/internal/origin"
	"lantern/internal/store"
)

func accessRoutes() []Route {
	device := func(r *Request) (Response, error) {
		return JSON(probeAnswer{Device: r.Device}), nil
	}
	return []Route{
		{Group: "device", Method: http.MethodPost, Path: "device", Access: DeviceAccess, Handle: device},
		{Group: "session", Method: http.MethodGet, Path: "session", Access: SessionAccess, Handle: device},
		{Group: "pairing", Method: http.MethodPost, Path: "tv-pairing", Access: PairingAccess, Handle: device},
		{Group: "open", Method: http.MethodGet, Path: "open", Access: OpenAccess, Handle: device},
	}
}

func TestAccessKindsDecideWhatARouteNeeds(t *testing.T) {
	f := newFixture(t, accessRoutes()...)
	f.do(call{method: "POST", path: "/api/device", headers: mutation(nil)}).expect(t, 401, errorJSON(MessageSignIn))
	f.do(call{method: "POST", path: "/api/device", cookie: signedIn(choosyToken)}).expect(t, 403, errorJSON(MessageNotFromLantern))
	f.do(call{method: "POST", path: "/api/device", headers: mutation(nil), cookie: signedIn(choosyToken)}).expect(t, 200, `{"profile":"","device":"`+Digest(choosyToken)+`"}`)
	f.do(call{path: "/api/session"}).expect(t, 200, `{"profile":"","device":""}`)
	f.do(call{path: "/api/session", cookie: signedIn(expiredToken)}).expect(t, 200, `{"profile":"","device":""}`)
	f.do(call{path: "/api/session", cookie: signedIn(memberToken)}).expect(t, 200, `{"profile":"","device":"`+Digest(memberToken)+`"}`)
	f.do(call{method: "POST", path: "/api/tv-pairing"}).expect(t, 403, errorJSON(MessageNotFromLantern))
	paired := f.do(call{method: "POST", path: "/api/tv-pairing", headers: mutation(map[string][]string{"Origin": {"https://elsewhere.example"}})})
	paired.expect(t, 200, `{"profile":"","device":""}`)
	if paired.header.Get("Access-Control-Allow-Origin") != "*" {
		t.Fatalf("pairing answers without CORS: %v", paired.header)
	}
	f.do(call{path: "/api/open", cookie: signedIn("not a token")}).expect(t, 200, `{"profile":"","device":""}`)
}

func TestSessionCookiesFollowNodeAttributes(t *testing.T) {
	plain := "lantern_device=abc; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000"
	for _, c := range []struct {
		secure bool
		scheme string
		want   string
	}{
		{false, "http", plain},
		{true, "http", plain + "; Secure"},
		{false, "https", plain + "; Secure"},
		{true, "https", plain + "; Secure"},
	} {
		scheme := c.scheme
		kernel := NewKernel(Options{SecureCookies: c.secure, Origin: func(*http.Request) origin.Origin { return origin.Origin{Scheme: scheme, Host: "lantern.test"} }})
		request := &Request{HTTP: httptest.NewRequest(http.MethodPost, "http://lantern.test/api/auth/demo", nil), kernel: kernel}
		if got := request.SessionCookie("abc"); got != c.want {
			t.Errorf("secure=%v %s: %q", c.secure, c.scheme, got)
		}
	}
}

func TestWithheldAndUnreadyGroupsAreProxied(t *testing.T) {
	f := newFixture(t)
	ready := false
	routes := append(probeRoutes(),
		Route{Group: "withheld", Method: http.MethodGet, Path: "withheld", Withheld: "not ported here", Handle: func(*Request) (Response, error) { return JSON("native"), nil }},
		Route{Group: "gated", Method: http.MethodGet, Path: "gated", Access: OpenAccess, Ready: func(context.Context, store.Querier) (bool, error) { return ready, nil }, Handle: func(*Request) (Response, error) { return JSON("native"), nil }},
		Route{Group: "failing", Method: http.MethodGet, Path: "failing", Access: OpenAccess, Ready: func(context.Context, store.Querier) (bool, error) { return true, errors.New("broken") }, Handle: func(*Request) (Response, error) { return JSON("native"), nil }},
	)
	router, disabled, err := NewRouter(t.Context(), f.kernel, routes, Selection{All: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(disabled) != 3 || disabled[0].Group != "withheld" || disabled[0].Reason != "not ported here" || disabled[0].Waiting || len(disabled[0].Missing) != 0 ||
		disabled[1].Group != "gated" || !disabled[1].Waiting || disabled[2].Group != "failing" || !disabled[2].Waiting {
		t.Fatalf("disabled %+v", disabled)
	}
	claims := func(path string) bool {
		request, _ := http.NewRequest(http.MethodGet, "http://lantern.test"+path, nil)
		_, ok := router.Claim(request)
		return ok
	}
	if claims("/api/withheld") || claims("/api/gated") || claims("/api/failing") {
		t.Fatal("a withheld, unready or failing group was claimed")
	}
	ready = true
	if !claims("/api/gated") {
		t.Fatal("the group was not claimed once ready")
	}
}

func TestANotReadyGroupIsLeftOutOfAllAndRunsOnlyWhenNamed(t *testing.T) {
	f := newFixture(t)
	routes := append(probeRoutes(), Route{Group: "unfinished", Method: http.MethodGet, Path: "unfinished", Access: OpenAccess, NotReady: "waits for slice 9", Handle: func(*Request) (Response, error) { return JSON("native"), nil }})
	claims := func(router *Router) bool {
		request, _ := http.NewRequest(http.MethodGet, "http://lantern.test/api/unfinished", nil)
		_, ok := router.Claim(request)
		return ok
	}
	all, disabled, err := NewRouter(t.Context(), f.kernel, routes, Selection{All: true})
	if err != nil {
		t.Fatal(err)
	}
	if claims(all) || slices.Contains(all.Enabled(), "unfinished") || len(disabled) != 1 || disabled[0].Group != "unfinished" || disabled[0].NotReady != "waits for slice 9" || disabled[0].Waiting || disabled[0].Reason != "" {
		t.Fatalf("all enabled %v, disabled %+v", all.Enabled(), disabled)
	}
	for _, chosen := range []Selection{{Groups: []string{"unfinished"}}, {All: true, Groups: []string{"unfinished"}}} {
		named, disabled, err := NewRouter(t.Context(), f.kernel, routes, chosen)
		if err != nil || len(disabled) != 0 || !claims(named) {
			t.Fatalf("%+v: claimed %v, disabled %+v, err %v", chosen, claims(named), disabled, err)
		}
	}
	other, disabled, err := NewRouter(t.Context(), f.kernel, routes, Selection{Groups: []string{"probe"}})
	if err != nil || len(disabled) != 0 || claims(other) {
		t.Fatalf("a selection naming other groups: claimed %v, disabled %+v", claims(other), disabled)
	}
}

func TestAGroupStartsOnlyWhenSelectedAndIsWithheldWhenItsStartRefuses(t *testing.T) {
	f := newFixture(t)
	starts := 0
	reason := ""
	routes := append(probeRoutes(), Route{Group: "owned", Method: http.MethodGet, Path: "owned", Access: OpenAccess, NotReady: "waits", Start: func(k *Kernel) string {
		if k != f.kernel {
			t.Error("the start hook did not get the router's kernel")
		}
		starts++
		return reason
	}, Handle: func(*Request) (Response, error) { return JSON("native"), nil }})
	if _, _, err := NewRouter(t.Context(), f.kernel, routes, Selection{All: true}); err != nil || starts != 0 {
		t.Fatalf("an unselected group started %d times: %v", starts, err)
	}
	router, disabled, err := NewRouter(t.Context(), f.kernel, routes, Selection{Groups: []string{"owned"}})
	if err != nil || starts != 1 || len(disabled) != 0 || !slices.Contains(router.Enabled(), "owned") {
		t.Fatalf("starts %d, disabled %+v, err %v", starts, disabled, err)
	}
	reason = "the directory is locked by another process"
	router, disabled, err = NewRouter(t.Context(), f.kernel, routes, Selection{Groups: []string{"owned"}})
	request, _ := http.NewRequest(http.MethodGet, "http://lantern.test/api/owned", nil)
	if _, claimed := router.Claim(request); err != nil || claimed || len(disabled) != 1 || disabled[0].Reason != reason || disabled[0].Waiting {
		t.Fatalf("a refused start: claimed %v, disabled %+v, err %v", claimed, disabled, err)
	}
}

func TestReadSessionsCannotWrite(t *testing.T) {
	f := newFixture(t)
	request := &Request{HTTP: httptest.NewRequest(http.MethodGet, "http://lantern.test/api/bootstrap", nil), kernel: f.kernel}
	err := request.ReadSession(func(s *Session) error {
		_, err := s.Exec("DELETE FROM devices")
		return err
	})
	if !errors.Is(err, errReadOnly) {
		t.Fatalf("a read session wrote: %v", err)
	}
}
