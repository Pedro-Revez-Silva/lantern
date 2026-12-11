package routes

import (
	"database/sql"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/config"
	"lantern/internal/delivery"
	"lantern/internal/frontdoor"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/origin"
	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

const (
	ownerToken  = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	memberToken = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	now         = int64(1795000000000)
)

type fixture struct {
	t      *testing.T
	raw    *sql.DB
	server *httptest.Server
	router *api.Router
	kernel *api.Kernel
	store  *store.Store
	env    nodeenv.Options
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	return newFixtureWith(t, nodeenv.Options{})
}

func newFixtureWith(t *testing.T, env nodeenv.Options) *fixture {
	t.Helper()
	return newFixtureWithClock(t, env, func() time.Time { return time.UnixMilli(now) })
}

func newFixtureWithClock(t *testing.T, env nodeenv.Options, clock func() time.Time) *fixture {
	t.Helper()
	if env.Media == (media.Options{}) {
		root := t.TempDir()
		env.Media = media.Options{PlaybackCacheRoot: root + "/cache/vod", LiveCacheRoot: root + "/cache/live"}
	}
	env.Notification.Owner = delivery.OwnerLanternd
	path := storetest.NewDatabase(t)
	f := &fixture{t: t, raw: storetest.Raw(t, path), env: env}
	storetest.CreateFirstUseTables(t, f.raw)
	seed, err := f.raw.Begin()
	if err != nil {
		t.Fatal(err)
	}
	for _, statement := range []string{
		"INSERT INTO accounts (id, username, name, password, is_admin, age_limit, created_at) VALUES ('home', 'owner', 'Home', 'scrypt:x:y', 1, 16, '2026-11-26 10:00:00')",
		"INSERT INTO profiles (id, account_id, name, avatar, is_manager, pin) VALUES ('owner', 'home', 'Owner', 'amber', 1, 'scrypt:a:b')",
		"INSERT INTO profiles (id, account_id, name, avatar, age_limit, can_request, can_record, disabled) VALUES ('member', 'home', 'Member', 'teal', 12, 0, 1, 0)",
		"INSERT INTO profiles (id, account_id, name, avatar, age_limit, disabled) VALUES ('retired', 'home', 'Retired', 'rose', 18, 1)",
	} {
		if _, err := seed.Exec(statement); err != nil {
			t.Fatal(statement, err)
		}
	}
	for i, device := range []struct{ raw, profile string }{{ownerToken, "owner"}, {memberToken, "member"}} {
		token := api.Digest(device.raw)
		for _, statement := range []struct {
			sql  string
			args []any
		}{
			{"INSERT INTO devices (token, active_profile_id, expires_at) VALUES (?, ?, ?)", []any{token, device.profile, now + 86400000}},
			{"INSERT INTO device_accounts (device_token, account_id) VALUES (?, 'home')", []any{token}},
			{"INSERT INTO account_sessions (id, device_token, account_id, label, created_at, last_seen_at, expires_at) VALUES (?, ?, 'home', ?, ?, ?, ?)", []any{"session-" + device.profile, token, "Device " + device.profile, now - int64(i), now - int64(10-i), now + 3600000}},
		} {
			if _, err := seed.Exec(statement.sql, statement.args...); err != nil {
				t.Fatal(statement.sql, err)
			}
		}
	}
	for _, event := range []struct {
		id, detail string
		at         int64
	}{
		{"event-1", `{}`, now - 5},
		{"event-2", `{"b":1,"2":"two","a":[1.50,1e21]}`, now - 1},
	} {
		if _, err := seed.Exec("INSERT INTO identity_events VALUES (?, 'home', 'owner', 'profile-edited', 'member', ?, ?)", event.id, event.detail, event.at); err != nil {
			t.Fatal(err)
		}
	}
	if err := seed.Commit(); err != nil {
		t.Fatal(err)
	}
	s, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	f.store = s
	kernel := api.NewKernel(api.Options{
		Store:                   s,
		Logger:                  slog.New(slog.NewTextHandler(io.Discard, nil)),
		Clock:                   clock,
		Origin:                  func(*http.Request) origin.Origin { return origin.Origin{Scheme: "http", Host: "lantern.test"} },
		Standalone:              env.Standalone,
		NativeJellyfinMigration: env.NativeJellyfinMigration,
		PTPTTitleExceptions:     env.PTPTTitleExceptions,
		PTPTIndexerID:           env.PTPTIndexerID,
		PTPTIndexerName:         env.PTPTIndexerName,
	})
	f.kernel = kernel
	t.Cleanup(kernel.Close)
	router, disabled, err := api.NewRouter(t.Context(), kernel, All(env), api.Selection{All: true, Groups: []string{"vod", numberingGroup, requestReviewGroup, legacyProgressGroup, libraryAccessGroup, VersionLabelsGroup, titleClassificationGroup}})
	disabled = slices.DeleteFunc(disabled, func(group api.Disabled) bool { return group.NotReady != "" })
	if err != nil || len(disabled) != 0 {
		t.Fatal(err, disabled)
	}
	f.router = router
	f.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handler, ok := router.Claim(r)
		if !ok {
			w.WriteHeader(http.StatusTeapot)
			return
		}
		handler.ServeHTTP(w, r)
	}))
	t.Cleanup(f.server.Close)
	return f
}

func (f *fixture) send(method, path, token, body string) (int, string) {
	f.t.Helper()
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	request, err := http.NewRequest(method, f.server.URL+path, reader)
	if err != nil {
		f.t.Fatal(err)
	}
	request.Header.Set("Cookie", "lantern_device="+token)
	request.Header.Set("X-Lantern-Request", "1")
	response, err := http.DefaultTransport.RoundTrip(request)
	if err != nil {
		f.t.Fatal(err)
	}
	defer response.Body.Close()
	payload, _ := io.ReadAll(response.Body)
	return response.StatusCode, string(payload)
}

func (f *fixture) stored(profile string) string {
	f.t.Helper()
	var preferences string
	if err := f.raw.QueryRow("SELECT preferences FROM profiles WHERE id=?", profile).Scan(&preferences); err != nil {
		f.t.Fatal(err)
	}
	return preferences
}

func expect(t *testing.T, status int, body string, wantStatus int, wantBody string) {
	t.Helper()
	if status != wantStatus || body != wantBody {
		t.Fatalf("got %d %s, want %d %s", status, body, wantStatus, wantBody)
	}
}

const invalid = `{"error":"Check the fields and try again."}`

func TestReadingPreferencesReserialisesTheStoredJSON(t *testing.T) {
	f := newFixture(t)
	status, body := f.send("GET", "/api/preferences", ownerToken, "")
	expect(t, status, body, 200, `{"subtitleLanguage":"en","audioLanguage":"original"}`)
	storetest.Exec(t, f.raw, "UPDATE profiles SET preferences=? WHERE id='owner'", "{ \"b\" : 1.0, \"2\":true, \"a\":\"<\\u2028>\", \"b\":2 }")
	status, body = f.send("GET", "/api/preferences", ownerToken, "")
	expect(t, status, body, 200, "{\"2\":true,\"b\":2,\"a\":\"< >\"}")
	storetest.Exec(t, f.raw, "UPDATE profiles SET preferences='not json' WHERE id='owner'")
	status, body = f.send("GET", "/api/preferences", ownerToken, "")
	expect(t, status, body, 500, `{"error":"Lantern could not complete this request."}`)
}

func TestSavingPreferencesEchoesTheParsedInputAndMergesInStoredOrder(t *testing.T) {
	f := newFixture(t)
	status, body := f.send("POST", "/api/preferences", ownerToken, `{"recordingQualityCap":null,"audioRole":"commentary","subtitleLanguage":"  pt-BR ","unknown":[1],"qualityCap":1080.0}`)
	expect(t, status, body, 200, `{"subtitleLanguage":"pt-BR","audioRole":"commentary","qualityCap":1080,"recordingQualityCap":null}`)
	if got := f.stored("owner"); got != `{"subtitleLanguage":"pt-BR","audioLanguage":"original","audioRole":"commentary","qualityCap":1080,"recordingQualityCap":null}` {
		t.Fatalf("stored %s", got)
	}
	status, body = f.send("POST", "/api/preferences", ownerToken, `{"liveQualityCap":2160,"audioLanguage":"off"}`)
	expect(t, status, body, 200, `{"audioLanguage":"off","liveQualityCap":2160}`)
	if got := f.stored("owner"); got != `{"subtitleLanguage":"pt-BR","audioLanguage":"off","audioRole":"commentary","qualityCap":1080,"recordingQualityCap":null,"liveQualityCap":2160}` {
		t.Fatalf("stored %s", got)
	}
	if got := f.stored("member"); got != `{"subtitleLanguage":"en","audioLanguage":"original"}` {
		t.Fatalf("another profile changed: %s", got)
	}
}

func TestAnEmptySaveRewritesTheStoredTextInNodeForm(t *testing.T) {
	f := newFixture(t)
	storetest.Exec(t, f.raw, "UPDATE profiles SET preferences='{ \"x\" : 1e2 }' WHERE id='owner'")
	status, body := f.send("POST", "/api/preferences", ownerToken, "")
	expect(t, status, body, 200, `{}`)
	if got := f.stored("owner"); got != `{"x":100}` {
		t.Fatalf("stored %s", got)
	}
}

func TestInvalidPreferencesAreRefusedWithoutAWrite(t *testing.T) {
	f := newFixture(t)
	before := f.stored("owner")
	for _, input := range []string{
		`[]`, `null`, `"x"`, `{"subtitleLanguage":"e"}`, `{"subtitleLanguage":"EN"}`, `{"subtitleLanguage":"en-"}`,
		`{"subtitleLanguage":"` + strings.Repeat("a", 3) + strings.Repeat("-abcdefgh", 4) + `"}`, `{"audioLanguage":7}`,
		`{"audioRole":"Main"}`, `{"qualityCap":0}`, `{"qualityCap":2161}`, `{"qualityCap":720.5}`, `{"qualityCap":"720"}`,
		`{"liveQualityCap":true}`, `{"recordingQualityCap":[]}`, `{"audioRole":null}`, `{"subtitleLanguage":null}`, `{bad json`,
	} {
		status, body := f.send("POST", "/api/preferences", ownerToken, input)
		expect(t, status, body, 400, invalid)
	}
	status, body := f.send("POST", "/api/preferences", ownerToken, `{"subtitleLanguage":"en"}`+strings.Repeat(" ", api.MaxBodyBytes))
	expect(t, status, body, 413, `{"error":"Request too large."}`)
	if got := f.stored("owner"); got != before {
		t.Fatalf("a refused save wrote %s", got)
	}
}

func TestHouseholdAccessForTheManager(t *testing.T) {
	f := newFixture(t)
	status, body := f.send("GET", "/api/household", ownerToken, "")
	expect(t, status, body, 200, householdWant)
}

func TestABlobLabelSerialisesAsNodesUint8Array(t *testing.T) {
	f := newFixture(t)
	storetest.Exec(t, f.raw, "UPDATE account_sessions SET label=x'41ff' WHERE id='session-member'")
	status, body := f.send("GET", "/api/household", ownerToken, "")
	expect(t, status, body, 200, strings.Replace(householdWant, `"label":"Device member"`, `"label":{"0":65,"1":255}`, 1))
}

var householdWant = `{"account":{"id":"home","name":"Home","username":"owner","isAdmin":true,"canRequest":true,"canRecord":true,"ageLimit":16},` +
	`"profiles":[` +
	`{"id":"owner","accountId":"home","accountName":"Home","name":"Owner","avatar":"amber","ageLimit":16,"canRequest":true,"canRecord":true,"locked":true,"isManager":true,"configuredAgeLimit":null,"configuredCanRequest":true,"configuredCanRecord":true,"disabled":false},` +
	`{"id":"member","accountId":"home","accountName":"Home","name":"Member","avatar":"teal","ageLimit":12,"canRequest":false,"canRecord":true,"locked":false,"isManager":false,"configuredAgeLimit":12,"configuredCanRequest":false,"configuredCanRecord":true,"disabled":false},` +
	`{"id":"retired","accountId":"home","accountName":"Home","name":"Retired","avatar":"rose","ageLimit":16,"canRequest":true,"canRecord":true,"locked":false,"isManager":false,"configuredAgeLimit":18,"configuredCanRequest":true,"configuredCanRecord":true,"disabled":true}],` +
	`"devices":[` +
	`{"id":"session-member","label":"Device member","current":false,"createdAt":1794999999999,"lastSeenAt":1794999999991,"expiresAt":1795003600000},` +
	`{"id":"session-owner","label":"Device owner","current":true,"createdAt":1795000000000,"lastSeenAt":1794999999990,"expiresAt":1795003600000}],` +
	`"events":[{"id":"event-2","kind":"profile-edited","subjectId":"member","at":1794999999999,"detail":{"2":"two","b":1,"a":[1.5,1e+21]}},` +
	`{"id":"event-1","kind":"profile-edited","subjectId":"member","at":1794999999995,"detail":{}}]}`

func TestHouseholdAccessNeedsTheManager(t *testing.T) {
	f := newFixture(t)
	status, body := f.send("GET", "/api/household", memberToken, "")
	expect(t, status, body, 403, `{"error":"This action requires the household owner."}`)
}

func TestDotSegmentAliasesOfNativeRoutesNeverReachNode(t *testing.T) {
	f := newFixture(t)
	var reached atomic.Int64
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reached.Add(1)
		w.WriteHeader(http.StatusTeapot)
	}))
	defer upstream.Close()
	target, _ := url.Parse(upstream.URL)
	front := httptest.NewServer(frontdoor.New(frontdoor.Options{
		Config: config.Config{Listen: "127.0.0.1:0", Upstream: target, MaxBodyBytes: 1 << 20},
		Native: f.router,
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	}))
	defer front.Close()
	paths := []string{"/api/./preferences", "/api/x/../preferences", "/api/%2e/preferences", "/api/%2E%2e/api/preferences", "/api/preferences/.", "/x/../api/preferences"}
	for _, method := range []string{http.MethodGet, http.MethodPost} {
		for _, path := range paths {
			var body io.Reader
			if method == http.MethodPost {
				body = strings.NewReader(`{"audioRole":"main"}`)
			}
			request, err := http.NewRequest(method, front.URL+path, body)
			if err != nil {
				t.Fatal(err)
			}
			request.URL.Opaque = path
			request.Header.Set("Cookie", "lantern_device="+ownerToken)
			request.Header.Set("X-Lantern-Request", "1")
			response, err := http.DefaultTransport.RoundTrip(request)
			if err != nil {
				t.Fatal(err)
			}
			payload, _ := io.ReadAll(response.Body)
			response.Body.Close()
			if response.StatusCode != 200 {
				t.Errorf("%s %s: %d %s", method, path, response.StatusCode, payload)
			}
		}
	}
	if reached.Load() != 0 {
		t.Fatalf("%d aliases of a native route reached Node", reached.Load())
	}
}

func (f *fixture) sendWithCookie(method, path, token string, body io.Reader) (int, string, string) {
	f.t.Helper()
	request, err := http.NewRequest(method, f.server.URL+path, body)
	if err != nil {
		f.t.Fatal(err)
	}
	request.Header.Set("Cookie", "lantern_device="+token)
	request.Header.Set("X-Lantern-Request", "1")
	response, err := http.DefaultTransport.RoundTrip(request)
	if err != nil {
		f.t.Fatal(err)
	}
	defer response.Body.Close()
	payload, _ := io.ReadAll(response.Body)
	return response.StatusCode, string(payload), response.Header.Get("Set-Cookie")
}
