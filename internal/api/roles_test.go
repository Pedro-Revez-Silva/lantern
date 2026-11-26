package api

import (
	"errors"
	"math"
	"net/http"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"lantern/internal/jsjson"
)

func roleRoutes() []Route {
	respond := func(err error) (Response, error) {
		if err != nil {
			return Response{}, err
		}
		return JSON(true), nil
	}
	return []Route{
		{Group: "roles", Method: http.MethodGet, Path: "manager", Handle: func(r *Request) (Response, error) {
			_, err := r.RequireManager(r.Profile)
			return respond(err)
		}},
		{Group: "roles", Method: http.MethodGet, Path: "admin", Handle: func(r *Request) (Response, error) {
			_, err := r.RequireAdmin(r.Profile)
			return respond(err)
		}},
		{Group: "roles", Method: http.MethodGet, Path: "attached", Handle: func(r *Request) (Response, error) {
			return respond(r.RequireAttached(r.HTTP.URL.Query().Get("account")))
		}},
	}
}

func TestRoleChecks(t *testing.T) {
	f := newFixture(t, roleRoutes()...)
	ownerCookie, memberCookie := signedIn(cookieToken), signedIn(memberToken)
	f.do(call{path: "/api/manager", cookie: ownerCookie}).expect(t, 200, "true")
	f.do(call{path: "/api/manager", cookie: memberCookie}).expect(t, 403, errorJSON(MessageOwnerOnly))
	f.do(call{path: "/api/admin", cookie: ownerCookie}).expect(t, 200, "true")
	f.do(call{path: "/api/attached?account=" + household, cookie: ownerCookie}).expect(t, 200, "true")
	f.do(call{path: "/api/attached?account=elsewhere", cookie: ownerCookie}).expect(t, 403, errorJSON(MessageSignInHousehold))

	f.exec("UPDATE accounts SET is_admin=0")
	f.do(call{path: "/api/admin", cookie: ownerCookie}).expect(t, 403, errorJSON(MessageOwnerOnly))

	f.exec("UPDATE account_sessions SET expires_at=? WHERE device_token=?", f.now.Load(), Digest(memberToken))
	f.do(call{path: "/api/manager", cookie: memberCookie}).expect(t, 403, errorJSON(MessageProfileGone))
}

func TestDemoHouseholdCannotAdministerAndIsHiddenWhenDemoIsOff(t *testing.T) {
	f := newFixture(t, roleRoutes()...)
	f.exec("INSERT INTO accounts (id, username, name, password, is_admin) VALUES ('demo-household', 'demo', 'Demo', 'x', 1)")
	f.exec("INSERT INTO profiles (id, account_id, name, avatar, is_manager) VALUES ('pedro', 'demo-household', 'Pedro', 'amber', 1)")
	token := Digest(unknownToken)
	f.exec("INSERT INTO devices (token, active_profile_id, expires_at) VALUES (?, 'pedro', ?)", token, f.now.Load()+60000)
	f.exec("INSERT INTO device_accounts (device_token, account_id) VALUES (?, 'demo-household')", token)
	f.exec("INSERT INTO account_sessions (id, device_token, account_id, expires_at) VALUES ('demo-session', ?, 'demo-household', ?)", token, f.now.Load()+60000)
	f.do(call{path: "/api/manager", cookie: signedIn(unknownToken)}).expect(t, 403, errorJSON(MessageProfileGone))
	f.kernel.demo = true
	f.do(call{path: "/api/manager", cookie: signedIn(unknownToken)}).expect(t, 200, "true")
	f.do(call{path: "/api/admin", cookie: signedIn(unknownToken)}).expect(t, 403, errorJSON(MessageDemoAdmin))
}

func TestRateLimiterFollowsNodeWindows(t *testing.T) {
	var now atomic.Int64
	now.Store(1_000_000)
	limiter := NewRateLimiter(func() time.Time { return time.UnixMilli(now.Load()) })
	for i := 1; i <= DefaultRateMaximum; i++ {
		if err := limiter.Hit("login:x", DefaultRateMaximum); err != nil {
			t.Fatalf("hit %d: %v", i, err)
		}
	}
	err := limiter.Hit("login:x", DefaultRateMaximum)
	var refused *Error
	if !errors.As(err, &refused) || refused.Status != 429 || refused.Message != MessageTooManyAttempts {
		t.Fatalf("hit 11: %v", err)
	}
	if err := limiter.Hit("login:y", DefaultRateMaximum); err != nil {
		t.Fatalf("another key was limited: %v", err)
	}
	now.Add(60000)
	if err := limiter.Hit("login:x", DefaultRateMaximum); err == nil {
		t.Fatal("the window ended at exactly 60 s; Node keeps it until it is older")
	}
	now.Add(1)
	if err := limiter.Hit("login:x", DefaultRateMaximum); err != nil {
		t.Fatalf("a new window was not opened: %v", err)
	}
}

func TestRateLimiterSweepsExpiredKeysAboveFiveThousand(t *testing.T) {
	var now atomic.Int64
	limiter := NewRateLimiter(func() time.Time { return time.UnixMilli(now.Load()) })
	for i := range 5001 {
		_ = limiter.Hit(strings.Repeat("k", 1)+string(rune(0x4e00+i)), 10)
	}
	now.Add(60001)
	_ = limiter.Hit("fresh", 10)
	if limiter.size() != 1 {
		t.Fatalf("%d buckets left after the sweep", limiter.size())
	}
}

func TestShapeFollowsZodObjects(t *testing.T) {
	fields := []Field{
		{Name: "name", Check: Text(Trim, Length(2, 3))},
		{Name: "mode", Check: OneOf("a", "b"), Optional: true},
		{Name: "count", Check: Nullable(Integer(1, 5)), Optional: true},
		{Name: "code", Check: Text(Matches(regexp.MustCompile(`^[a-z]+$`))), Optional: true},
	}
	parse := func(text string) (string, bool) {
		value, err := jsjson.Parse(text)
		if err != nil {
			t.Fatal(err)
		}
		shaped, err := Shape(value, fields...)
		if err != nil {
			return "", false
		}
		encoded, _ := jsjson.Marshal(shaped)
		return string(encoded), true
	}
	accepted := map[string]string{
		`{"count":3,"name":" ab ","extra":1}`: `{"name":"ab","count":3}`,
		`{"name":"😀😀"}`:                       `{"name":"😀😀"}`,
		`{"name":"😀😀x"}`:                      `{"name":"😀😀x"}`,
		`{"name":"abc","count":null}`:         `{"name":"abc","count":null}`,
		`{"name":"abc","count":5.0}`:          `{"name":"abc","count":5}`,
		`{"code":"x","mode":"b","name":"xy"}`: `{"name":"xy","mode":"b","code":"x"}`,
	}
	for input, want := range accepted {
		if got, ok := parse(input); !ok || got != want {
			t.Errorf("%s: got %s %v, want %s", input, got, ok, want)
		}
	}
	for _, input := range []string{
		`{}`, `[]`, `null`, `"ab"`, `{"name":1}`, `{"name":"a"}`, `{"name":"abcd"}`, `{"name":"😀"}`,
		`{"name":"ab","mode":"c"}`, `{"name":"ab","count":0}`, `{"name":"ab","count":1.5}`, `{"name":"ab","count":"1"}`,
		`{"name":"ab","count":true}`, `{"name":"ab","code":"X"}`, `{"name":"ab","mode":null}`, `{"name":"ab","count":1e400}`,
	} {
		if got, ok := parse(input); ok {
			t.Errorf("%s was accepted as %s", input, got)
		}
	}
}

func TestJavaScriptNumberCoercion(t *testing.T) {
	cases := map[any]float64{nil: 0, true: 1, " 12 ": 12, "0x1f": 31, "1e3": 1000, "": 0, "Infinity": math.Inf(1), ".5": 0.5, "5.": 5}
	for value, want := range cases {
		if got := Number(value); got != want {
			t.Errorf("Number(%#v) = %v, want %v", value, got, want)
		}
	}
	for _, value := range []any{"abc", "1,2", "0x", "--1", []byte{1, 2}} {
		if got := Number(value); !math.IsNaN(got) {
			t.Errorf("Number(%#v) = %v, want NaN", value, got)
		}
	}
	if got := Number([]byte{49}); got != 49 {
		t.Errorf("a one-byte blob is the text 49: %v", got)
	}
	if got := MathMin(12.0, 7.0); got != 7 {
		t.Errorf("MathMin: %v", got)
	}
	if got := MathMin(0.0, math.Copysign(0, -1)); !math.Signbit(got) {
		t.Errorf("Math.min(0, -0) is -0")
	}
}
