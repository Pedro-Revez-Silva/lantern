package parity

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
)

const requestFile = `{
  "headers": [
    {"name": "Content-Type"},
    {"name": "set-cookie", "mask": "[0-9a-f]{64}"}
  ],
  "fields": [
    {"path": "profiles.*.lastSeen"}
  ],
  "requests": [
    {"name": "shell", "path": "/"},
    {"name": "sign in", "method": "POST", "path": "/login", "json": {"username": "{{user}}"}, "jar": "owner", "status": 200, "fields": [{"path": "session", "match": "^[0-9a-f]{64}$"}]},
    {"name": "who am i", "path": "/me", "jar": "owner", "status": 200},
    {"name": "anonymous", "path": "/me", "status": 401}
  ]
}`

func token() string {
	raw := make([]byte, 32)
	_, _ = rand.Read(raw)
	return hex.EncodeToString(raw)
}

type fakeLantern struct {
	shell     string
	name      string
	extraJSON string
}

func (f fakeLantern) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/":
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, f.shell)
	case "/login":
		session := token()
		http.SetCookie(w, &http.Cookie{Name: "lantern_device", Value: session, Path: "/", HttpOnly: true})
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintf(w, `{"session":%q}`, session)
	case "/me":
		if _, err := r.Cookie("lantern_device"); err != nil {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			fmt.Fprint(w, `{"error":"Sign in to continue."}`)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintf(w, `{"profiles":[{"name":%q,"lastSeen":%q}]%s}`, f.name, token(), f.extraJSON)
	}
}

func runAgainst(t *testing.T, left, right http.Handler) []Result {
	t.Helper()
	spec, err := Load(strings.NewReader(requestFile), map[string]string{"user": `o"wner`})
	if err != nil {
		t.Fatal(err)
	}
	serverA := httptest.NewServer(left)
	defer serverA.Close()
	serverB := httptest.NewServer(right)
	defer serverB.Close()
	a, err := NewTarget("a", serverA.URL)
	if err != nil {
		t.Fatal(err)
	}
	b, err := NewTarget("b", serverB.URL)
	if err != nil {
		t.Fatal(err)
	}
	return Run(context.Background(), spec, a, b)
}

func differences(results []Result) map[string][]string {
	found := map[string][]string{}
	for _, result := range results {
		if len(result.Differences) > 0 {
			found[result.Request.Name] = result.Differences
		}
	}
	return found
}

func TestEquivalentTargetsShowNoDifferences(t *testing.T) {
	same := fakeLantern{shell: "<html>shell</html>", name: "Owner"}
	if found := differences(runAgainst(t, same, same)); len(found) != 0 {
		t.Fatalf("unexpected differences: %v", found)
	}
}

func TestDifferencesAreReportedByRequest(t *testing.T) {
	left := fakeLantern{shell: "<html>shell</html>", name: "Owner"}
	right := fakeLantern{shell: "<html>shell!</html>", name: "Guest", extraJSON: `,"debug":true`}
	want := map[string][]string{
		"shell": {"body: length 18 sha256 " + digestPrefix("<html>shell</html>") + " vs length 19 sha256 " + digestPrefix("<html>shell!</html>")},
		"who am i": {
			`body $.debug: present only on one side (absent vs true)`,
			`body $.profiles.0.name: "Owner" vs "Guest"`,
		},
	}
	if found := differences(runAgainst(t, left, right)); !reflect.DeepEqual(found, want) {
		t.Fatalf("got %#v\nwant %#v", found, want)
	}
}

func TestStatusExpectationsCatchSharedFailures(t *testing.T) {
	broken := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusForbidden)
		fmt.Fprint(w, `{"error":"Cross-origin requests are not allowed."}`)
	})
	found := differences(runAgainst(t, broken, broken))
	want := []string{"status: a=403, the request file expects 200", "status: b=403, the request file expects 200", "body session: required by a match rule, but missing on a", "body session: required by a match rule, but missing on b"}
	if !reflect.DeepEqual(found["sign in"], want) {
		t.Fatalf("sign in: %q", found["sign in"])
	}
}

func TestPatternRulesStillCheckTheValueShape(t *testing.T) {
	right := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/login" {
			w.Header().Set("Content-Type", "application/json")
			http.SetCookie(w, &http.Cookie{Name: "lantern_device", Value: token(), Path: "/", HttpOnly: true})
			fmt.Fprint(w, `{"session":"not-a-token"}`)
			return
		}
		fakeLantern{shell: "<html>shell</html>", name: "Owner"}.ServeHTTP(w, r)
	})
	found := differences(runAgainst(t, fakeLantern{shell: "<html>shell</html>", name: "Owner"}, right))
	if want := []string{"body $.session: " + fingerprint(`"not-a-token"`) + " does not match ^[0-9a-f]{64}$"}; !reflect.DeepEqual(found["sign in"], want) {
		t.Fatalf("sign in: %q", found["sign in"])
	}
}

func TestRequestFilesAreValidatedBeforeAnythingIsSent(t *testing.T) {
	cases := map[string]string{
		`{"requests":[{"path":"/{{missing}}"}]}`:                             "variables with no value: missing",
		`{"requests":[{"path":"/","bodyy":"x"}]}`:                            `unknown field "bodyy"`,
		`{"requests":[{"path":"relative"}]}`:                                 "path must start with /",
		`{"requests":[{"path":"/","compare":"fuzzy"}]}`:                      "compare must be bytes, length or none",
		`{"requests":[{"path":"/","body":"x","json":{}}]}`:                   "give one of body, json or bodyBase64",
		`{"headers":[{"name":"ETag","mask":"("}],"requests":[{"path":"/"}]}`: "header Etag mask",
		`{"requests":[]}`: "lists no requests",
	}
	for file, want := range cases {
		_, err := Load(strings.NewReader(file), nil)
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: error %v, want %q", file, err, want)
		}
	}
}

func digestPrefix(body string) string {
	sum := sha256.Sum256([]byte(body))
	return hex.EncodeToString(sum[:])[:12]
}

func TestBodyMasksHideOnlyTheVolatileText(t *testing.T) {
	file := `{"bodyMasks":[{"pattern":"u:[0-9]{13}"}],"requests":[{"name":"shell","path":"/"}]}`
	spec, err := Load(strings.NewReader(file), nil)
	if err != nil {
		t.Fatal(err)
	}
	shell := func(stamp, title string) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/html")
			fmt.Fprintf(w, "<html><title>%s</title><script>{u:%s}</script></html>", title, stamp)
		})
	}
	check := func(left, right http.Handler) []string {
		serverA, serverB := httptest.NewServer(left), httptest.NewServer(right)
		defer serverA.Close()
		defer serverB.Close()
		a, _ := NewTarget("a", serverA.URL)
		b, _ := NewTarget("b", serverB.URL)
		return Run(context.Background(), spec, a, b)[0].Differences
	}
	if got := check(shell("1795666192534", "Lantern"), shell("1795666192547", "Lantern")); len(got) != 0 {
		t.Fatalf("masked timestamps still differ: %q", got)
	}
	if got := check(shell("1795666192534", "Lantern"), shell("1795666192547", "Lanterm")); len(got) != 1 || !strings.HasPrefix(got[0], "body after masks:") {
		t.Fatalf("a real difference was hidden: %q", got)
	}
}
