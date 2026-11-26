package api

import (
	"database/sql"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"lantern/internal/jsjson"
	"lantern/internal/origin"
	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

const (
	cookieToken  = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	expiredToken = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	choosyToken  = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
	nativeToken  = "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
	hiddenToken  = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
	memberToken  = "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
	unknownToken = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	household    = "acct-home"
	owner        = "profile-owner"
	member       = "profile-member"
	hidden       = "profile-hidden"
	external     = "http://lantern.test"
)

type execer interface {
	Exec(string, ...any) (sql.Result, error)
}

type fixture struct {
	t      *testing.T
	raw    *sql.DB
	target execer
	store  *store.Store
	server *httptest.Server
	now    atomic.Int64
	kernel *Kernel
	router *Router
}

func newFixture(t *testing.T, routes ...Route) *fixture {
	t.Helper()
	path := storetest.NewDatabase(t)
	f := &fixture{t: t, raw: storetest.Raw(t, path)}
	f.now.Store(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC).UnixMilli())
	seeding, err := f.raw.Begin()
	if err != nil {
		t.Fatal(err)
	}
	f.target = seeding
	f.seed()
	if err := seeding.Commit(); err != nil {
		t.Fatal(err)
	}
	f.target = f.raw
	s, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	f.store = s
	f.kernel = NewKernel(Options{
		Store:  s,
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		Clock:  func() time.Time { return time.UnixMilli(f.now.Load()) },
		Origin: func(*http.Request) origin.Origin { return origin.Origin{Scheme: "http", Host: "lantern.test"} },
	})
	if len(routes) == 0 {
		routes = probeRoutes()
	}
	router, disabled, err := NewRouter(t.Context(), f.kernel, routes, Selection{All: true})
	if err != nil || len(disabled) > 0 {
		t.Fatalf("router: %v %v", err, disabled)
	}
	f.router = router
	f.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if handler, ok := router.Claim(r); ok {
			handler.ServeHTTP(w, r)
			return
		}
		w.WriteHeader(http.StatusTeapot)
	}))
	t.Cleanup(f.server.Close)
	return f
}

func (f *fixture) exec(statement string, args ...any) {
	f.t.Helper()
	if _, err := f.target.Exec(statement, args...); err != nil {
		f.t.Fatalf("%s: %v", statement, err)
	}
}

func (f *fixture) seed() {
	future, past := f.now.Load()+86400000, f.now.Load()-1
	f.exec("INSERT INTO accounts (id, username, name, password, is_admin) VALUES (?, 'owner', 'Home', 'scrypt:x:y', 1)", household)
	f.exec("INSERT INTO profiles (id, account_id, name, avatar, is_manager) VALUES (?, ?, 'Owner', 'amber', 1)", owner, household)
	f.exec("INSERT INTO profiles (id, account_id, name, avatar, age_limit) VALUES (?, ?, 'Member', 'teal', 12)", member, household)
	f.exec("INSERT INTO profiles (id, account_id, name, avatar, disabled) VALUES (?, ?, 'Hidden', 'rose', 1)", hidden, household)
	for _, device := range []struct {
		raw     string
		profile any
		expires int64
	}{
		{cookieToken, owner, future},
		{expiredToken, owner, past},
		{choosyToken, nil, future},
		{nativeToken, owner, future},
		{hiddenToken, hidden, future},
		{memberToken, member, future},
	} {
		token := Digest(device.raw)
		f.exec("INSERT INTO devices (token, active_profile_id, expires_at) VALUES (?, ?, ?)", token, device.profile, device.expires)
		f.exec("INSERT INTO device_accounts (device_token, account_id) VALUES (?, ?)", token, household)
		f.exec("INSERT INTO account_sessions (id, device_token, account_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)", "session-"+device.raw[:4], token, household, f.now.Load(), future)
	}
	f.exec("INSERT INTO native_devices (device_token, created_at) VALUES (?, ?)", Digest(nativeToken), f.now.Load())
}

type call struct {
	method  string
	path    string
	body    string
	headers map[string][]string
	cookie  string
}

type answer struct {
	status int
	header http.Header
	body   string
}

func (f *fixture) do(c call) answer {
	f.t.Helper()
	if c.method == "" {
		c.method = http.MethodGet
	}
	var body io.Reader
	if c.body != "" {
		body = strings.NewReader(c.body)
	}
	request, err := http.NewRequest(c.method, f.server.URL+c.path, body)
	if err != nil {
		f.t.Fatal(err)
	}
	for name, values := range c.headers {
		for _, value := range values {
			request.Header.Add(name, value)
		}
	}
	if c.cookie != "" {
		request.Header.Set("Cookie", c.cookie)
	}
	response, err := http.DefaultTransport.RoundTrip(request)
	if err != nil {
		f.t.Fatal(err)
	}
	defer response.Body.Close()
	payload, err := io.ReadAll(response.Body)
	if err != nil {
		f.t.Fatal(err)
	}
	return answer{status: response.StatusCode, header: response.Header, body: string(payload)}
}

func signedIn(token string) string {
	return "lantern_device=" + token
}

func mutation(extra map[string][]string) map[string][]string {
	headers := map[string][]string{"X-Lantern-Request": {"1"}}
	for name, values := range extra {
		headers[name] = values
	}
	return headers
}

func (a answer) expect(t *testing.T, status int, body string) {
	t.Helper()
	if a.status != status || a.body != body {
		t.Fatalf("got %d %s, want %d %s", a.status, a.body, status, body)
	}
}

func errorJSON(message string) string {
	encoded, _ := jsjson.Marshal(errorBody{Error: message})
	return string(encoded)
}

type probeAnswer struct {
	Profile string `json:"profile"`
	Device  string `json:"device"`
}

func probeRoutes() []Route {
	answer := func(r *Request) (Response, error) {
		return JSON(probeAnswer{Profile: r.Profile.ID, Device: r.Device}), nil
	}
	return []Route{
		{Group: "probe", Method: http.MethodGet, Path: "probe", Handle: answer},
		{Group: "probe", Method: http.MethodPost, Path: "probe", Handle: answer},
		{Group: "body", Method: http.MethodPost, Path: "body", Handle: func(r *Request) (Response, error) {
			value, err := r.ReadJSON()
			if err != nil {
				return Response{}, err
			}
			return JSON(value), nil
		}},
	}
}
