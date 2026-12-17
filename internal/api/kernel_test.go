package api

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

func ownerAnswer(device string) string {
	return `{"profile":"` + owner + `","device":"` + Digest(device) + `"}`
}

func TestPathsAreClaimedExactlyAsNodeNormalisesThem(t *testing.T) {
	f := newFixture(t)
	for _, path := range []string{"/api/probe", "/api/probe/", "/api/probe?x=1", "/api/./probe", "/api/x/../probe", "/api/%2e/probe", "/api/x/%2E%2e/probe/."} {
		f.do(call{path: path, cookie: signedIn(cookieToken)}).expect(t, 200, ownerAnswer(cookieToken))
	}
	for _, path := range []string{"/api/probe//", "/api//probe", "/api/prob%65", "/api/PROBE", "/apiprobe", "/probe", "/api/probe/x"} {
		if got := f.do(call{path: path, cookie: signedIn(cookieToken)}); got.status != http.StatusTeapot {
			t.Errorf("%s was claimed: %d %s", path, got.status, got.body)
		}
	}
	if got := f.do(call{method: http.MethodHead, path: "/api/probe", cookie: signedIn(cookieToken)}); got.status != http.StatusTeapot {
		t.Errorf("HEAD was claimed: %d", got.status)
	}
}

func TestResponsesCarryNodeHeaders(t *testing.T) {
	f := newFixture(t)
	got := f.do(call{path: "/api/probe", cookie: signedIn(cookieToken)})
	for name, want := range map[string]string{
		"Content-Type":           "application/json",
		"Cache-Control":          "no-store",
		"X-Content-Type-Options": "nosniff",
		"Content-Length":         strconv.Itoa(len(ownerAnswer(cookieToken))),
	} {
		if got.header.Get(name) != want {
			t.Errorf("%s: %q, want %q", name, got.header.Get(name), want)
		}
	}
	if got.header.Get("Access-Control-Allow-Origin") != "" {
		t.Error("a cookie request received CORS headers")
	}
}

func TestMutationsNeedTheLanternMarker(t *testing.T) {
	f := newFixture(t)
	cookie := signedIn(cookieToken)
	f.do(call{method: "POST", path: "/api/probe", cookie: cookie}).expect(t, 403, errorJSON(MessageNotFromLantern))
	f.do(call{method: "POST", path: "/api/probe", cookie: cookie, headers: map[string][]string{"X-Lantern-Request": {"true"}}}).expect(t, 403, errorJSON(MessageNotFromLantern))
	f.do(call{method: "POST", path: "/api/probe", cookie: cookie, headers: map[string][]string{"X-Lantern-Request": {"1", "1"}}}).expect(t, 403, errorJSON(MessageNotFromLantern))
	f.do(call{method: "POST", path: "/api/probe", headers: mutation(nil)}).expect(t, 401, errorJSON(MessageSignIn))
	f.do(call{method: "POST", path: "/api/probe", cookie: cookie, headers: mutation(nil)}).expect(t, 200, ownerAnswer(cookieToken))
	f.do(call{path: "/api/probe", cookie: cookie}).expect(t, 200, ownerAnswer(cookieToken))
}

func TestCrossOriginMutationsAreRefusedUnlessPairedTV(t *testing.T) {
	f := newFixture(t)
	cookie := signedIn(cookieToken)
	post := func(headers map[string][]string, cookie string) answer {
		return f.do(call{method: "POST", path: "/api/probe", cookie: cookie, headers: mutation(headers)})
	}
	post(map[string][]string{"Origin": {"https://evil.example"}}, cookie).expect(t, 403, errorJSON(MessageCrossOrigin))
	post(map[string][]string{"Origin": {external, external}}, cookie).expect(t, 403, errorJSON(MessageCrossOrigin))
	post(map[string][]string{"Origin": {"http://lantern.test:80"}}, cookie).expect(t, 403, errorJSON(MessageCrossOrigin))
	post(map[string][]string{"Origin": {external}}, cookie).expect(t, 200, ownerAnswer(cookieToken))
	post(map[string][]string{"Origin": {""}}, cookie).expect(t, 200, ownerAnswer(cookieToken))
	post(map[string][]string{"Origin": {"null"}, "Authorization": {"LanternDevice " + nativeToken}}, "").expect(t, 200, ownerAnswer(nativeToken))
	post(map[string][]string{"Origin": {"null"}, "Authorization": {"LanternDevice " + cookieToken}}, cookie).expect(t, 403, errorJSON(MessageCrossOrigin))
	post(map[string][]string{"Origin": {"null"}, "Authorization": {"LanternDevice " + strings.ToUpper(nativeToken)}}, "").expect(t, 403, errorJSON(MessageCrossOrigin))
}

func TestCookieSessions(t *testing.T) {
	f := newFixture(t)
	cases := map[string]struct {
		cookie string
		status int
		body   string
	}{
		"no cookie":                 {"", 401, errorJSON(MessageSignIn)},
		"short token":               {signedIn(cookieToken[:63]), 401, errorJSON(MessageSignIn)},
		"upper-case token":          {signedIn(strings.ToUpper(cookieToken)), 401, errorJSON(MessageSignIn)},
		"unknown token":             {signedIn(unknownToken), 401, errorJSON(MessageSignIn)},
		"expired":                   {signedIn(expiredToken), 401, errorJSON(MessageSignIn)},
		"first of two":              {signedIn(cookieToken) + "; " + signedIn(expiredToken), 200, ownerAnswer(cookieToken)},
		"expired first":             {signedIn(expiredToken) + "; " + signedIn(cookieToken), 401, errorJSON(MessageSignIn)},
		"among others with padding": {"theme=dark;\t " + signedIn(cookieToken) + " ;x=1", 200, ownerAnswer(cookieToken)},
		"Latin-1 no-break space":    {"theme=dark;\xa0" + signedIn(cookieToken), 200, ownerAnswer(cookieToken)},
		"UTF-8 no-break space":      {"theme=dark;\xc2\xa0" + signedIn(cookieToken), 401, errorJSON(MessageSignIn)},
		"name prefix only":          {"xlantern_device=" + cookieToken, 401, errorJSON(MessageSignIn)},
		"no active profile":         {signedIn(choosyToken), 401, errorJSON(MessageChooseProfile)},
		"disabled active profile":   {signedIn(hiddenToken), 403, errorJSON(MessageProfileGone)},
		"member":                    {signedIn(memberToken), 200, `{"profile":"` + member + `","device":"` + Digest(memberToken) + `"}`},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			f.do(call{path: "/api/probe", cookie: c.cookie}).expect(t, c.status, c.body)
		})
	}
}

func TestTwoCookieHeadersJoinLikeNode(t *testing.T) {
	f := newFixture(t)
	got := f.do(call{path: "/api/probe", headers: map[string][]string{"Cookie": {"theme=dark", signedIn(cookieToken)}}})
	got.expect(t, 200, ownerAnswer(cookieToken))
}

func TestPairedTVSessions(t *testing.T) {
	f := newFixture(t)
	cookie := signedIn(cookieToken)
	cases := map[string]struct {
		authorization string
		cookie        string
		status        int
		body          string
	}{
		"valid":                         {"LanternDevice " + nativeToken, "", 200, ownerAnswer(nativeToken)},
		"browser session as TV token":   {"LanternDevice " + cookieToken, "", 401, errorJSON(MessageSignIn)},
		"malformed with a valid cookie": {"LanternDevice not-a-token", cookie, 401, errorJSON(MessageSignIn)},
		"unknown with a valid cookie":   {"LanternDevice " + unknownToken, cookie, 401, errorJSON(MessageSignIn)},
		"trailing text":                 {"LanternDevice " + nativeToken + " x", cookie, 401, errorJSON(MessageSignIn)},
		"pairing scheme uses cookie":    {"LanternPair " + nativeToken, cookie, 200, ownerAnswer(cookieToken)},
		"bearer uses cookie":            {"Bearer " + nativeToken, cookie, 200, ownerAnswer(cookieToken)},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			got := f.do(call{path: "/api/probe", cookie: c.cookie, headers: map[string][]string{"Authorization": {c.authorization}}})
			got.expect(t, c.status, c.body)
			wantCORS := strings.HasPrefix(c.authorization, "LanternDevice ") || strings.HasPrefix(c.authorization, "LanternPair ")
			if hasCORS := got.header.Get("Access-Control-Allow-Origin") == "*"; hasCORS != wantCORS {
				t.Fatalf("CORS %v, want %v", hasCORS, wantCORS)
			}
			if wantCORS && (got.header.Get("Access-Control-Allow-Methods") != "GET,HEAD,POST,PATCH,DELETE,OPTIONS" ||
				got.header.Get("Access-Control-Allow-Headers") != "Authorization,Content-Type,X-Lantern-Request,X-Lantern-Profile" ||
				got.header.Get("Access-Control-Max-Age") != "600") {
				t.Fatalf("CORS headers %v", got.header)
			}
		})
	}
}

func TestSessionExpiryIsCheckedAgainstTheClock(t *testing.T) {
	f := newFixture(t)
	f.do(call{path: "/api/probe", cookie: signedIn(cookieToken)}).expect(t, 200, ownerAnswer(cookieToken))
	f.now.Add(86400000)
	f.do(call{path: "/api/probe", cookie: signedIn(cookieToken)}).expect(t, 401, errorJSON(MessageSignIn))
}

func TestExpectedProfileMustBeTheActiveOne(t *testing.T) {
	f := newFixture(t)
	cookie := signedIn(cookieToken)
	cases := map[string]struct {
		path    string
		headers map[string][]string
		status  int
	}{
		"header matches":           {"/api/probe", map[string][]string{"X-Lantern-Profile": {owner}}, 200},
		"header differs":           {"/api/probe", map[string][]string{"X-Lantern-Profile": {member}}, 409},
		"query matches":            {"/api/probe?profile=" + owner, nil, 200},
		"query differs":            {"/api/probe?profile=" + member, nil, 409},
		"query encoded":            {"/api/probe?profile=profile%2Downer", nil, 200},
		"query plus is a space":    {"/api/probe?profile=profile+owner", nil, 409},
		"first query value counts": {"/api/probe?profile=" + owner + "&profile=" + member, nil, 200},
		"empty query ignored":      {"/api/probe?profile=", nil, 200},
		"header wins over query":   {"/api/probe?profile=" + member, map[string][]string{"X-Lantern-Profile": {owner}}, 200},
		"empty header uses query":  {"/api/probe?profile=" + member, map[string][]string{"X-Lantern-Profile": {""}}, 409},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			got := f.do(call{path: c.path, cookie: cookie, headers: c.headers})
			if got.status != c.status {
				t.Fatalf("status %d %s, want %d", got.status, got.body, c.status)
			}
			if c.status == 409 && got.body != errorJSON(MessageProfileChanged) {
				t.Fatalf("body %s", got.body)
			}
		})
	}
}

func TestSearchParamFollowsURLSearchParams(t *testing.T) {
	cases := map[string]struct {
		query string
		value string
		found bool
	}{
		"plain":          {"profile=abc", "abc", true},
		"absent":         {"other=1", "", false},
		"no equals":      {"profile", "", true},
		"bad escape":     {"profile=%zz%4", "%zz%4", true},
		"utf-8 escape":   {"profile=%C3%A9", "é", true},
		"invalid utf-8":  {"profile=%FF", "\uFFFD", true},
		"encoded name":   {"pro%66ile=x", "x", true},
		"empty pairs":    {"&&profile=y&", "y", true},
		"fragment":       {"profile=a#b", "a", true},
		"raw latin byte": {"profile=\xe9", "é", true},
	}
	for name, c := range cases {
		request, _ := http.NewRequest(http.MethodGet, "http://x/", nil)
		request.URL.RawQuery = c.query
		value, found := searchParam(request, "profile")
		if value != c.value || found != c.found {
			t.Errorf("%s: got %q %v, want %q %v", name, value, found, c.value, c.found)
		}
	}
}

func lastSeen(t *testing.T, f *fixture, token string) any {
	t.Helper()
	var value any
	if err := f.raw.QueryRow("SELECT last_seen_at FROM account_sessions WHERE device_token=?", Digest(token)).Scan(&value); err != nil {
		t.Fatal(err)
	}
	return value
}

func TestTouchGrantWritesAtMostOncePerMinute(t *testing.T) {
	f := newFixture(t)
	cookie := signedIn(cookieToken)
	start := f.now.Load()
	f.do(call{path: "/api/probe", cookie: cookie}).expect(t, 200, ownerAnswer(cookieToken))
	if got := lastSeen(t, f, cookieToken); got != start {
		t.Fatalf("first request: last_seen_at %v, want %d", got, start)
	}
	f.now.Add(60000)
	f.do(call{path: "/api/probe", cookie: cookie})
	if got := lastSeen(t, f, cookieToken); got != start {
		t.Fatalf("exactly 60 s later: last_seen_at %v, want it unchanged at %d", got, start)
	}
	f.now.Add(1)
	time.Sleep(store.ReleaseGap)
	f.do(call{path: "/api/probe", cookie: cookie, headers: map[string][]string{"X-Lantern-Profile": {member}}}).expect(t, 409, errorJSON(MessageProfileChanged))
	if got := lastSeen(t, f, cookieToken); got != start+60001 {
		t.Fatalf("after 60.001 s: last_seen_at %v, want %d (even when the request then fails)", got, start+60001)
	}
}

func TestTouchGrantLeavesTheLockToOthersRightAfterAGoWrite(t *testing.T) {
	f := newFixture(t)
	f.do(call{path: "/api/probe", cookie: signedIn(cookieToken)})
	first := lastSeen(t, f, cookieToken)
	f.now.Add(120000)
	f.do(call{path: "/api/probe", cookie: signedIn(memberToken)})
	if got := lastSeen(t, f, memberToken); got != nil {
		t.Fatalf("a second activity write followed the first within %s: %v", store.ReleaseGap, got)
	}
	if first == nil {
		t.Fatal("the first activity write did not happen")
	}
}

func TestTouchGrantSkipsQuietlyWhenAnotherWriterHoldsTheLock(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	holder, err := f.raw.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer holder.Close()
	storetest.ExecConn(t, holder, "BEGIN IMMEDIATE")
	started := time.Now()
	f.do(call{path: "/api/probe", cookie: signedIn(cookieToken)}).expect(t, 200, ownerAnswer(cookieToken))
	if waited := time.Since(started); waited > 2*time.Second {
		t.Fatalf("the request waited %s for the other writer", waited)
	}
	storetest.ExecConn(t, holder, "ROLLBACK")
	if got := lastSeen(t, f, cookieToken); got != nil {
		t.Fatalf("last_seen_at %v was written despite the lock", got)
	}
	f.do(call{path: "/api/probe", cookie: signedIn(cookieToken)})
	if got := lastSeen(t, f, cookieToken); got != f.now.Load() {
		t.Fatalf("the next request did not record activity: %v", got)
	}
}

func settingValue(t *testing.T, f *fixture, key string) any {
	t.Helper()
	var value any
	err := f.raw.QueryRow("SELECT value FROM settings WHERE key=?", key).Scan(&value)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	return value
}

func TestWritesAreAuthorisedInsideTheirTransaction(t *testing.T) {
	cases := map[string]struct {
		change []string
		status int
		body   string
	}{
		"selection cleared":                              {[]string{"UPDATE devices SET active_profile_id=NULL WHERE token=:device"}, 401, errorJSON(MessageChooseProfile)},
		"selection switched":                             {[]string{"UPDATE devices SET active_profile_id='" + member + "' WHERE token=:device"}, 409, errorJSON(MessageProfileSwitched)},
		"grant revoked":                                  {[]string{"DELETE FROM device_accounts WHERE device_token=:device"}, 403, errorJSON(MessageProfileGone)},
		"grant expired":                                  {[]string{"UPDATE account_sessions SET expires_at=0 WHERE device_token=:device"}, 403, errorJSON(MessageProfileGone)},
		"device signed out":                              {[]string{"DELETE FROM devices WHERE token=:device"}, 401, errorJSON(MessageChooseProfile)},
		"profile disabled":                               {[]string{"UPDATE profiles SET disabled=1 WHERE id='" + owner + "'"}, 403, errorJSON(MessageProfileGone)},
		"household disabled":                             {[]string{"UPDATE accounts SET disabled=1"}, 403, errorJSON(MessageProfileGone)},
		"PIN set, selection cleared as Node does":        {[]string{"UPDATE profiles SET pin='scrypt:a:b' WHERE id='" + owner + "'", "UPDATE devices SET active_profile_id=NULL WHERE active_profile_id='" + owner + "'"}, 401, errorJSON(MessageChooseProfile)},
		"profile row deleted under a dangling selection": {[]string{"PRAGMA foreign_keys=OFF", "DELETE FROM profiles WHERE id='" + owner + "'"}, 403, errorJSON(MessageProfileGone)},
		"nothing changed":                                {nil, 200, `"written"`},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			var f *fixture
			var called atomic.Bool
			route := Route{Group: "write", Method: http.MethodPost, Path: "write", Handle: func(r *Request) (Response, error) {
				if _, err := r.ReadJSON(); err != nil {
					return Response{}, err
				}
				conn, err := f.raw.Conn(context.Background())
				if err != nil {
					return Response{}, err
				}
				for _, statement := range c.change {
					statement = strings.ReplaceAll(statement, ":device", "'"+Digest(cookieToken)+"'")
					if _, err := conn.ExecContext(context.Background(), statement); err != nil {
						return Response{}, err
					}
				}
				conn.Close()
				err = r.Write(func(w *Writing) error {
					called.Store(true)
					_, err := w.Exec("INSERT INTO settings (key, value) VALUES ('written', ?)", w.Profile.ID)
					return err
				})
				if err != nil {
					return Response{}, err
				}
				return JSON("written"), nil
			}}
			f = newFixture(t, route)
			f.do(call{method: "POST", path: "/api/write", cookie: signedIn(cookieToken), headers: mutation(nil)}).expect(t, c.status, c.body)
			wrote := settingValue(t, f, "written")
			if c.status == 200 {
				if wrote != owner || !called.Load() {
					t.Fatalf("the write did not happen: %v", wrote)
				}
				return
			}
			if wrote != nil || called.Load() {
				t.Fatalf("the handler ran or the row was written after the change: %v", wrote)
			}
		})
	}
}

func TestReadsSeeOneSnapshotFromActorToLastQuery(t *testing.T) {
	var f *fixture
	var before, after int
	route := Route{Group: "read", Method: http.MethodGet, Path: "read", Handle: func(r *Request) (Response, error) {
		if r.HTTP.URL.Query().Get("change") == "before" {
			f.exec("UPDATE devices SET active_profile_id=NULL WHERE token=?", Digest(cookieToken))
		}
		err := r.Read(func(s *Scope) error {
			if _, err := s.RequireManager(); err != nil {
				return err
			}
			if err := s.QueryRow("SELECT COUNT(*) FROM identity_events").Scan(&before); err != nil {
				return err
			}
			f.exec("UPDATE profiles SET pin='scrypt:a:b' WHERE id=?", owner)
			f.exec("UPDATE devices SET active_profile_id=NULL WHERE active_profile_id=?", owner)
			f.exec("INSERT INTO identity_events VALUES ('pin-changed', ?, ?, 'profile-protected', ?, '{}', 1)", household, owner, owner)
			if _, err := s.RequireManager(); err != nil {
				return err
			}
			return s.QueryRow("SELECT COUNT(*) FROM identity_events").Scan(&after)
		})
		if err != nil {
			return Response{}, err
		}
		return JSON([]int{before, after}), nil
	}}
	f = newFixture(t, route)
	f.do(call{path: "/api/read", cookie: signedIn(cookieToken)}).expect(t, 200, "[0,0]")
	f.do(call{path: "/api/read", cookie: signedIn(cookieToken)}).expect(t, 401, errorJSON(MessageChooseProfile))
	f.exec("UPDATE devices SET active_profile_id=? WHERE token=?", owner, Digest(cookieToken))
	f.do(call{path: "/api/read?change=before", cookie: signedIn(cookieToken)}).expect(t, 401, errorJSON(MessageChooseProfile))
}

func TestBodyReader(t *testing.T) {
	f := newFixture(t)
	post := func(body string, headers map[string][]string) answer {
		return f.do(call{method: "POST", path: "/api/body", body: body, cookie: signedIn(cookieToken), headers: mutation(headers)})
	}
	padded := `{"a":1}` + strings.Repeat(" ", MaxBodyBytes-7)
	post(padded, nil).expect(t, 200, `{"a":1}`)
	post(padded+" ", nil).expect(t, 413, errorJSON(MessageTooLarge))
	post("", nil).expect(t, 200, `{}`)
	post("\ufeff", nil).expect(t, 200, `{}`)
	post("\ufeff{\"b\":2}", nil).expect(t, 200, `{"b":2}`)
	post("\ufeff\ufeff{}", nil).expect(t, 400, errorJSON(MessageInvalidFields))
	post("{\"s\":\"a\xffb\xc3\"}", nil).expect(t, 200, "{\"s\":\"a\uFFFDb\uFFFD\"}")
	post("{bad", nil).expect(t, 400, errorJSON(MessageInvalidFields))
	post("[1,2]", nil).expect(t, 200, `[1,2]`)
}

func TestBodyReaderRefusesADeclaredOversizedBodyBeforeReading(t *testing.T) {
	f := newFixture(t)
	request, err := http.NewRequest(http.MethodPost, f.server.URL+"/api/body", strings.NewReader(strings.Repeat("x", MaxBodyBytes+1)))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Cookie", signedIn(cookieToken))
	request.Header.Set("X-Lantern-Request", "1")
	response, err := http.DefaultTransport.RoundTrip(request)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != 413 || request.ContentLength != MaxBodyBytes+1 {
		t.Fatalf("status %d", response.StatusCode)
	}
}

func TestChunkedBodiesAreCutAtTheLimit(t *testing.T) {
	f := newFixture(t)
	reader, writer := io.Pipe()
	go func() {
		chunk := []byte(strings.Repeat(" ", 4096))
		for range 64 {
			if _, err := writer.Write(chunk); err != nil {
				return
			}
		}
		writer.Close()
	}()
	request, err := http.NewRequest(http.MethodPost, f.server.URL+"/api/body", reader)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Cookie", signedIn(cookieToken))
	request.Header.Set("X-Lantern-Request", "1")
	response, err := http.DefaultTransport.RoundTrip(request)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	reader.Close()
	if response.StatusCode != 413 || request.ContentLength > 0 {
		t.Fatalf("status %d, content length %d", response.StatusCode, request.ContentLength)
	}
}

func TestUnexpectedErrorsBecomeTheGenericFailure(t *testing.T) {
	f := newFixture(t, Route{Group: "broken", Method: http.MethodGet, Path: "broken", Handle: func(r *Request) (Response, error) {
		return Response{}, errors.New("database exploded")
	}}, Route{Group: "private", Method: http.MethodGet, Path: "private", Handle: func(r *Request) (Response, error) {
		if r.HTTP.URL.Query().Get("fail") != "" {
			return Response{}, &Error{Status: 404, Message: "Gone.", Code: "gone"}
		}
		return Response{Status: 201, Body: []string{}, CacheControl: "private, no-store"}, nil
	}})
	broken := f.do(call{path: "/api/broken", cookie: signedIn(cookieToken)})
	broken.expect(t, 500, errorJSON(MessageInternal))
	private := f.do(call{path: "/api/private", cookie: signedIn(cookieToken)})
	private.expect(t, 201, `[]`)
	if private.header.Get("Cache-Control") != "private, no-store" {
		t.Fatalf("cache control %q", private.header.Get("Cache-Control"))
	}
	failed := f.do(call{path: "/api/private?fail=1", cookie: signedIn(cookieToken)})
	failed.expect(t, 404, `{"error":"Gone.","code":"gone"}`)
	if failed.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("an error kept the route's cache control: %q", failed.header.Get("Cache-Control"))
	}
}

func TestRouteSelectionSwitchesGroupsOff(t *testing.T) {
	f := newFixture(t)
	router, disabled, err := NewRouter(t.Context(), f.kernel, probeRoutes(), Selection{Groups: []string{"body"}})
	if err != nil || len(disabled) != 0 {
		t.Fatal(err, disabled)
	}
	claims := func(method, path string) bool {
		request, _ := http.NewRequest(method, "http://lantern.test"+path, nil)
		_, ok := router.Claim(request)
		return ok
	}
	if claims("GET", "/api/probe") || claims("POST", "/api/probe") || !claims("POST", "/api/body") {
		t.Fatalf("enabled groups %v", router.Enabled())
	}
	none, _, err := NewRouter(t.Context(), f.kernel, probeRoutes(), Selection{})
	if err != nil || len(none.Enabled()) != 0 {
		t.Fatalf("none: %v %v", err, none.Enabled())
	}
	if _, _, err := NewRouter(t.Context(), f.kernel, probeRoutes(), Selection{Groups: []string{"probe", "nonsense"}}); err == nil || !strings.Contains(err.Error(), "nonsense") {
		t.Fatalf("an unknown group was accepted: %v", err)
	}
}

func TestGroupsWhoseTablesNodeHasNotCreatedGoNativeOnceNodeCreatesThem(t *testing.T) {
	f := newFixture(t)
	routes := append(probeRoutes(), Route{Group: "lazy", Method: http.MethodGet, Path: "lazy", Tables: []store.Table{
		{Name: "created_later", Columns: []string{"id"}},
	}, Handle: func(*Request) (Response, error) { return JSON("native"), nil }})
	router, disabled, err := NewRouter(t.Context(), f.kernel, routes, Selection{All: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(disabled) != 1 || disabled[0].Group != "lazy" || !disabled[0].Waiting || strings.Join(disabled[0].Missing, "|") != "table created_later" {
		t.Fatalf("disabled %+v", disabled)
	}
	if strings.Join(router.Enabled(), ",") != "probe,body" || strings.Join(router.Waiting(), ",") != "lazy" {
		t.Fatalf("enabled %v, waiting %v", router.Enabled(), router.Waiting())
	}
	claims := func() bool {
		request, _ := http.NewRequest(http.MethodGet, "http://lantern.test/api/lazy", nil)
		_, ok := router.Claim(request)
		return ok
	}
	if claims() {
		t.Fatal("a group whose table is missing was claimed")
	}
	storetest.Exec(t, f.raw, "CREATE TABLE created_later (id TEXT)")
	if claims() {
		t.Fatal("the group was re-checked before the interval passed")
	}
	time.Sleep(recheckInterval + 50*time.Millisecond)
	if !claims() || !claims() {
		t.Fatal("the group did not go native once Node created its table")
	}
}

func TestPathPatternsFollowNodeDispatch(t *testing.T) {
	cases := []struct {
		pattern string
		path    string
		params  map[string]string
	}{
		{"favorites/:title/*", "favorites/x", map[string]string{"title": "x"}},
		{"favorites/:title/*", "favorites/x/extra/more", map[string]string{"title": "x"}},
		{"favorites/:title/*", "favorites//x", nil},
		{"favorites/:title/*", "favorites", nil},
		{"recommendations/:title/feedback", "recommendations/x/feedback", map[string]string{"title": "x"}},
		{"recommendations/:title/feedback", "recommendations/x/feedback/y", nil},
		{"recommendations/:title/feedback", "recommendations//feedback", nil},
		{"issues/...issue", "issues/a/b", map[string]string{"issue": "a/b"}},
		{"issues/...issue", "issues//x", map[string]string{"issue": "/x"}},
		{"issues/...issue", "issues", nil},
		{"history", "history", map[string]string{}},
		{"history", "history/x", nil},
	}
	for _, c := range cases {
		params, ok := match(strings.Split(c.pattern, "/"), strings.Split(c.path, "/"))
		if ok != (c.params != nil) || (ok && fmt.Sprint(params) != fmt.Sprint(c.params)) {
			t.Errorf("%s against %s: %v %v, want %v", c.pattern, c.path, params, ok, c.params)
		}
	}
}

func TestAFullWriteQueueAnswers503WithoutTouchingSQLite(t *testing.T) {
	f := newFixture(t)
	limited, err := store.OpenWith(f.store.Path(), store.Limits{WriteWait: time.Minute, WriteQueue: 1, Fairness: store.DefaultFairness})
	if err != nil {
		t.Fatal(err)
	}
	defer limited.Close()
	queue := fillTheWriteQueue(t, limited)
	defer queue.drain(t)

	reachedHandler, enteredWrite := false, false
	route := Route{Group: "queue", Method: http.MethodPost, Path: "queue", Handle: func(r *Request) (Response, error) {
		reachedHandler = true
		err := r.Write(func(*Writing) error {
			enteredWrite = true
			return nil
		})
		if err != nil {
			return Response{}, err
		}
		return JSON(true), nil
	}}
	kernel := NewKernel(Options{Store: limited, Logger: f.kernel.logger, Clock: f.kernel.clock, Origin: f.kernel.origin})
	router, _, err := NewRouter(t.Context(), kernel, []Route{route}, Selection{All: true})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	request := httptest.NewRequestWithContext(ctx, http.MethodPost, "/api/queue", nil)
	request.Header.Set("Cookie", signedIn(cookieToken))
	request.Header.Set("X-Lantern-Request", "1")
	handler, claimed := router.Claim(request)
	if !claimed {
		t.Fatal("the test route was not claimed")
	}
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if ctx.Err() != nil {
		t.Fatalf("the refusal did not return before the request was cancelled: %v", ctx.Err())
	}
	if response.Code != 503 || response.Body.String() != errorJSON(MessageBusy) ||
		response.Header().Get("Retry-After") != "1" || response.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("got %d %v %s", response.Code, response.Header(), response.Body.String())
	}
	if !reachedHandler {
		t.Fatal("the request did not reach the route's overload check")
	}
	if enteredWrite {
		t.Fatal("the refused request entered the write transaction")
	}
}

func TestABusyTimeoutAfterTheSlotAnswers503(t *testing.T) {
	route := Route{Group: "locked", Method: http.MethodPost, Path: "locked", Handle: func(r *Request) (Response, error) {
		if err := r.Write(func(*Writing) error { return nil }); err != nil {
			return Response{}, err
		}
		return JSON(true), nil
	}}
	f := newFixture(t, route)
	holder, err := f.raw.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer holder.Close()
	storetest.ExecConn(t, holder, "BEGIN IMMEDIATE")
	started := time.Now()
	got := f.do(call{method: "POST", path: "/api/locked", cookie: signedIn(cookieToken), headers: mutation(nil)})
	waited := time.Since(started)
	storetest.ExecConn(t, holder, "ROLLBACK")
	got.expect(t, 503, errorJSON(MessageBusy))
	if got.header.Get("Retry-After") != "1" || got.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("headers %v", got.header)
	}
	if waited < time.Duration(store.BusyTimeoutMillis)*time.Millisecond {
		t.Fatalf("answered after %s, before SQLite's busy timeout", waited)
	}
	time.Sleep(store.ReleaseGap)
	f.do(call{method: "POST", path: "/api/locked", cookie: signedIn(cookieToken), headers: mutation(nil)}).expect(t, 200, "true")
}

func nodeProfileMessages(t *testing.T) (switched, changed string) {
	t.Helper()
	raw, err := os.ReadFile("../../src/server/http.ts")
	if err != nil {
		t.Fatal(err)
	}
	text := string(raw)
	find := func(pattern string) string {
		match := regexp.MustCompile(pattern).FindStringSubmatch(text)
		if match == nil {
			t.Fatalf("http.ts no longer has %s", pattern)
		}
		return match[1]
	}
	return find(`if \(fresh\.id !== current\.id\) fail\(409, '([^']+)'\)`), find(`if \(expectedProfile && expectedProfile !== current\.id\)\s*fail\(409, '([^']+)'\)`)
}

func TestProfileRechecksUseNodesMessages(t *testing.T) {
	switched, changed := nodeProfileMessages(t)
	if MessageProfileSwitched != switched || MessageProfileChanged != changed {
		t.Fatalf("Go answers %q and %q; Node's checkedProfile says %q and its X-Lantern-Profile check says %q", MessageProfileSwitched, MessageProfileChanged, switched, changed)
	}
	for _, method := range []string{http.MethodGet, http.MethodPost} {
		t.Run(method, func(t *testing.T) {
			var f *fixture
			route := Route{Group: "recheck", Method: method, Path: "recheck", Handle: func(r *Request) (Response, error) {
				if _, err := f.raw.Exec("UPDATE devices SET active_profile_id=? WHERE token=?", member, Digest(cookieToken)); err != nil {
					return Response{}, err
				}
				work := func(s *Scope) error { return nil }
				if method == http.MethodGet {
					return JSON("read"), r.Read(work)
				}
				return JSON("written"), r.Write(func(w *Writing) error { return work(&w.Scope) })
			}}
			f = newFixture(t, route)
			headers := map[string][]string{"X-Lantern-Profile": {owner}}
			if method == http.MethodPost {
				headers = mutation(headers)
			}
			f.do(call{method: method, path: "/api/recheck", cookie: signedIn(cookieToken), headers: headers, body: "{}"}).expect(t, 409, errorJSON(switched))
		})
	}
}

func TestStoredDataGoHasNotProvenAnswers503SoTheClientRetries(t *testing.T) {
	route := Route{Group: "unproven", Method: http.MethodGet, Path: "unproven", Handle: func(r *Request) (Response, error) {
		return Response{}, fmt.Errorf("reading a stored date: %w", ErrUnproven)
	}}
	f := newFixture(t, route)
	got := f.do(call{method: "GET", path: "/api/unproven", cookie: signedIn(cookieToken)})
	got.expect(t, 503, errorJSON(MessageBusy))
	if got.header.Get("Retry-After") != "1" || got.header.Get("Cache-Control") != "no-store" {
		t.Fatalf("headers %v", got.header)
	}
}

func TestPlaybackCapabilityIsRedactedFromErrorsOnEquivalentPaths(t *testing.T) {
	var logs bytes.Buffer
	kernel := NewKernel(Options{Logger: slog.New(slog.NewTextHandler(&logs, nil))})
	id := "0123456789abcdef0123456789abcdef"
	for _, prefix := range []string{"/api/playback/", "/api/x/../playback/", "/api/x/%2e%2e/playback/"} {
		logs.Reset()
		request := httptest.NewRequest(http.MethodGet, prefix+id+"/original", nil)
		response := kernel.failure(request, fmt.Errorf("unexpected storage error for %s", id))
		if response.Status != 500 || !strings.Contains(logs.String(), "Lantern playback request failed") ||
			strings.Contains(logs.String(), id) {
			t.Fatal("missing or unredacted playback failure")
		}
	}
}

func TestAppleCapabilitiesAreRedactedFromErrorsOnEquivalentPaths(t *testing.T) {
	var logs bytes.Buffer
	kernel := NewKernel(Options{Logger: slog.New(slog.NewTextHandler(&logs, nil))})
	sentinel := "S3CR3TSENTINEL0123456789abcdefghijklmnopq"
	paths := []string{
		"/api/apple-app/manifest/" + sentinel + ".plist",
		"/api/apple-app/download/" + sentinel + "/9-0123456789abcdef.ipa",
		"/api/apple-app/altstore/" + sentinel + ".json",
		"/api/apple-app/altstore/download/" + sentinel + "/9-0123456789abcdef.ipa",
		"/api/x/../apple-app/altstore/" + sentinel + ".json",
		"/api/x/%2e%2e/apple-app/manifest/" + sentinel + ".plist",
	}
	for _, path := range paths {
		for _, method := range []string{http.MethodGet, http.MethodHead} {
			logs.Reset()
			request := httptest.NewRequest(method, path, nil)
			response := kernel.failure(request, fmt.Errorf("unexpected storage error for %s", sentinel))
			logged := logs.String()
			if response.Status != 500 || !strings.Contains(logged, "Lantern Apple app request failed") ||
				strings.Contains(logged, sentinel) || strings.Contains(logged, "/api/") ||
				strings.Contains(logged, "manifest") || strings.Contains(logged, "altstore") {
				t.Fatalf("missing or unredacted Apple failure: %s / %s", logged, path)
			}
			body, ok := response.Body.(errorBody)
			if !ok || body.Error != MessageInternal || strings.Contains(body.Error, sentinel) {
				t.Fatalf("response leaked capability or lost generic error: %+v", response.Body)
			}
		}
	}
}
