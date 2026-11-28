package parity

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
)

func fixed(contentType, body string, header ...string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for i := 0; i+1 < len(header); i += 2 {
			w.Header().Add(header[i], header[i+1])
		}
		w.Header().Set("Content-Type", contentType)
		_, _ = w.Write([]byte(body))
	})
}

func TestTrailingDataAfterJSONIsADifference(t *testing.T) {
	file := `{"requests":[{"path":"/"}]}`
	for _, body := range []string{`{"ok":true}{"ok":true}`, `{"ok":true} garbage`, `{"ok":true}]`} {
		got := runOne(t, file, fixed("application/json", body), fixed("application/json", body))
		if want := []string{"body $: a has data after the JSON value", "body $: b has data after the JSON value"}; !reflect.DeepEqual(got.Differences, want) {
			t.Fatalf("%q: %q", body, got.Differences)
		}
	}
	if got := runOne(t, file, fixed("application/json", "{\"ok\":true}\n"), fixed("application/json", "{\"ok\":true}  ")); len(got.Differences) != 0 {
		t.Fatalf("trailing whitespace is not data: %q", got.Differences)
	}
}

func TestMatchRulesRequireTheirField(t *testing.T) {
	file := `{"requests":[{"path":"/","fields":[{"path":"token","match":"^[0-9a-f]{8}$"},{"path":"items.*.id","match":"^i[0-9]$"}]}]}`
	complete := `{"token":"0123abcd","items":[{"id":"i1"}]}`
	if got := runOne(t, file, fixed("application/json", complete), fixed("application/json", `{"token":"89abcdef","items":[{"id":"i2"}]}`)); len(got.Differences) != 0 {
		t.Fatalf("matching values differed: %q", got.Differences)
	}
	got := runOne(t, file, fixed("application/json", complete), fixed("application/json", `{"items":[]}`))
	want := []string{
		"body $.items: 1 items vs 0 items",
		"body $.token: present only on one side (" + fingerprint(`"0123abcd"`) + " vs absent)",
		"body token: required by a match rule, but missing on b",
	}
	if !reflect.DeepEqual(got.Differences, want) {
		t.Fatalf("got %q\nwant %q", got.Differences, want)
	}
	both := runOne(t, file, fixed("application/json", `{}`), fixed("application/json", `{}`))
	if len(both.Differences) != 4 {
		t.Fatalf("a field missing on both sides passed: %q", both.Differences)
	}
	partial := `{"token":"0123abcd","items":[{"id":"i1"},{"name":"x"}]}`
	every := runOne(t, file, fixed("application/json", partial), fixed("application/json", partial))
	if want := []string{"body items.*.id: required by a match rule, but missing on a", "body items.*.id: required by a match rule, but missing on b"}; !reflect.DeepEqual(every.Differences, want) {
		t.Fatalf("a wildcard rule satisfied by one element of several: %q", every.Differences)
	}
}

func TestRequestRulesWinOverGeneralRules(t *testing.T) {
	file := `{"fields":[{"path":"id"}],"requests":[{"path":"/","fields":[{"path":"id","match":"^p-"}]}]}`
	got := runOne(t, file, fixed("application/json", `{"id":"p-1"}`), fixed("application/json", `{"id":"x-2"}`))
	if want := []string{`body $.id: "x-2" does not match ^p-`}; !reflect.DeepEqual(got.Differences, want) {
		t.Fatalf("%q", got.Differences)
	}
}

func TestRequiredHeadersMustBePresent(t *testing.T) {
	file := `{"headers":[{"name":"ETag","required":true},{"name":"X-Optional"}],"requests":[{"path":"/"}]}`
	got := runOne(t, file, fixed("text/plain", "x"), fixed("text/plain", "x"))
	if want := []string{"header Etag: required, but absent on both sides"}; !reflect.DeepEqual(got.Differences, want) {
		t.Fatalf("%q", got.Differences)
	}
}

func TestKnownDifferencesAreShownAndMustKeepHappening(t *testing.T) {
	file := `{"headers":[{"name":"Content-Type"}],"requests":[{"path":"/","compare":"none","knownDifferences":[{"header":"content-type","reason":"Go drops Content-Type on 304"}]}]}`
	got := runOne(t, file, fixed("image/png", ""), fixed("", ""))
	if len(got.Differences) != 0 || len(got.Known) != 1 || !strings.Contains(got.Known[0], "Go drops Content-Type on 304") {
		t.Fatalf("differences %q, known %q", got.Differences, got.Known)
	}
	gone := runOne(t, file, fixed("image/png", ""), fixed("image/png", ""))
	if want := []string{"header Content-Type: the known difference (Go drops Content-Type on 304) did not occur"}; !reflect.DeepEqual(gone.Differences, want) {
		t.Fatalf("%q", gone.Differences)
	}
}

func TestSecretsAreRedactedInEverythingPrinted(t *testing.T) {
	secret := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	file := `{"headers":[{"name":"Set-Cookie"},{"name":"Authorization"}],"requests":[{"path":"/Items?api_key=` + secret + `&ApiKey=` + secret + `&x=1"}]}`
	left := fixed("application/json", `{"AccessToken":"`+secret+`","password":"hunter2","name":"a"}`, "Set-Cookie", "lantern_device="+secret+"; Path=/; HttpOnly", "Authorization", "MediaBrowser Token="+secret)
	right := fixed("application/json", `{"AccessToken":"other`+secret+`","password":"hunter3","name":"b"}`, "Set-Cookie", "lantern_device=ff"+secret+"; Path=/; HttpOnly", "Authorization", "MediaBrowser Token=x"+secret)
	result := runOne(t, file, left, right)
	var out bytes.Buffer
	Print(&out, []Result{result}, "http://user:pass@127.0.0.1:1/?token="+secret, "http://127.0.0.1:2")
	printed := out.String()
	for _, leaked := range []string{secret, "hunter2", "hunter3", "user:pass"} {
		if strings.Contains(printed, leaked) {
			t.Fatalf("printed output contains %q:\n%s", leaked, printed)
		}
	}
	for _, kept := range []string{"x=1", `"a" vs "b"`, "Path=/", "HttpOnly", "MediaBrowser <redacted"} {
		if !strings.Contains(printed, kept) {
			t.Fatalf("printed output lost %q:\n%s", kept, printed)
		}
	}
}

func TestWriteComparisonsNeedTwoServersAndTwoDatabases(t *testing.T) {
	server := httptest.NewServer(fixed("text/plain", "x"))
	defer server.Close()
	other := httptest.NewServer(fixed("text/plain", "x"))
	defer other.Close()
	writes, _ := Load(strings.NewReader(`{"requests":[{"method":"POST","path":"/api/preferences"}]}`), nil)
	reads, _ := Load(strings.NewReader(`{"requests":[{"path":"/api/preferences"}]}`), nil)
	same, _ := NewTarget("a", server.URL)
	alias, _ := NewTarget("b", strings.Replace(server.URL, "127.0.0.1", "localhost", 1)+"/")
	elsewhere, _ := NewTarget("b", other.URL)
	ctx := context.Background()
	if err := GuardWrites(ctx, writes, same, alias, "", ""); err == nil || !strings.Contains(err.Error(), "both reach") {
		t.Fatalf("one server under two names: %v", err)
	}
	if err := GuardWrites(ctx, reads, same, alias, "", ""); err != nil {
		t.Fatalf("reads may share a server: %v", err)
	}
	directory := t.TempDir()
	database := filepath.Join(directory, "lantern.sqlite")
	if err := os.WriteFile(database, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(directory, "link.sqlite")
	if err := os.Symlink(database, link); err != nil {
		t.Fatal(err)
	}
	if err := GuardWrites(ctx, writes, same, elsewhere, database, link); err == nil || !strings.Contains(err.Error(), "same database file") {
		t.Fatalf("one database under two names: %v", err)
	}
	if err := GuardWrites(ctx, writes, same, elsewhere, "", ""); err == nil || !strings.Contains(err.Error(), "give -db-a and -db-b") {
		t.Fatalf("two servers without database files: %v", err)
	}
	copyB := filepath.Join(directory, "copy.sqlite")
	if err := os.WriteFile(copyB, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := GuardWrites(ctx, writes, same, elsewhere, database, copyB); err != nil {
		t.Fatalf("two servers and two databases: %v", err)
	}
	for _, file := range []string{
		`{"requests":[{"path":"/api/tv-pairing/status"}]}`,
		`{"requests":[{"path":"/api/tv-pairing/./status"}]}`,
		`{"requests":[{"path":"/api/tv-pairing/unused/%2E%2e/status?x=1"}]}`,
		`{"requests":[{"path":"/jellyfin/QuickConnect/Initiate?x=1"}]}`,
		`{"requests":[{"path":"/QuickConnect/Initiate"}]}`,
		`{"requests":[{"path":"/api/auth/oidc/callback?code=1"}]}`,
		`{"requests":[{"path":"/api/notifications"}]}`,
		`{"requests":[{"path":"/api/activity/notifications?limit=5"}]}`,
		`{"requests":[{"path":"/api/profiles","changesState":true}]}`,
	} {
		spec, err := Load(strings.NewReader(file), nil)
		if err != nil {
			t.Fatal(err)
		}
		if err := GuardWrites(ctx, spec, same, elsewhere, "", ""); err == nil {
			t.Fatalf("%s: a state-changing read ran without database files", file)
		}
	}
}

func TestBaseURLsCarryNoQueryFragmentOrCredentials(t *testing.T) {
	for _, base := range []string{"http://127.0.0.1:1/?x=1", "http://127.0.0.1:1/#f", "http://u:secret@127.0.0.1:1"} {
		_, err := NewTarget("a", base)
		if err == nil || strings.Contains(err.Error(), "secret") {
			t.Fatalf("%s: %v", base, err)
		}
	}
}

func TestJSONBodiesMustBeWellFormedEvenWhenBothSidesAgree(t *testing.T) {
	file := `{"requests":[{"path":"/"}]}`
	for body, want := range map[string]string{
		`{"ok":tru`:             "body $: a is not valid JSON under its JSON content type",
		`{"a":1,"a":2}`:         `body $: a repeats a member name in one object (duplicate member "a")`,
		`{"x":[{"b":1,"b":1}]}`: `body $: a repeats a member name in one object (duplicate member "b")`,
	} {
		got := runOne(t, file, fixed("application/json", body), fixed("application/json", body))
		if len(got.Differences) != 2 || got.Differences[0] != want {
			t.Fatalf("%s: %q", body, got.Differences)
		}
	}
	declared := runOne(t, `{"requests":[{"path":"/","compare":"bytes"}]}`, fixed("application/json", `{"ok":tru`), fixed("application/json", `{"ok":tru`))
	if len(declared.Differences) != 0 {
		t.Fatalf("a byte comparison was held to JSON rules: %q", declared.Differences)
	}
}

func TestARuleUnderAnIgnoredFieldIsASpecError(t *testing.T) {
	for _, file := range []string{
		`{"fields":[{"path":"profile"}],"requests":[{"path":"/","fields":[{"path":"profile.id","match":"^p"}]}]}`,
		`{"requests":[{"path":"/","fields":[{"path":"items.*"},{"path":"items.0.id","match":"x"}]}]}`,
	} {
		if _, err := Load(strings.NewReader(file), nil); err == nil || !strings.Contains(err.Error(), "which is ignored, so it would never be checked") {
			t.Fatalf("%s: %v", file, err)
		}
	}
}

func TestPerSideStatusCasesStillCheckHeaders(t *testing.T) {
	file := `{"headers":[{"name":"ETag","required":true},{"name":"Content-Type"}],"requests":[{"method":"POST","path":"/","statusA":403,"statusB":200,
		"expectHeaders":[{"side":"b","name":"Set-Cookie","match":"^lantern_device=[0-9a-f]{64};.*; Secure$"}],
		"knownDifferences":[{"header":"Content-Type","reason":"b answers with its own envelope"}]}]}`
	status := func(code int, contentType string, header ...string) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			for i := 0; i+1 < len(header); i += 2 {
				w.Header().Add(header[i], header[i+1])
			}
			w.Header().Set("Content-Type", contentType)
			w.WriteHeader(code)
		})
	}
	cookie := "lantern_device=" + strings.Repeat("a", 64) + "; Path=/; HttpOnly"
	got := runOne(t, file, status(403, "application/json"), status(200, "text/plain", "Set-Cookie", cookie))
	want := []string{
		"header Etag: required, but absent on both sides",
		`header Set-Cookie on b: ["lantern_device=` + fingerprint(strings.Repeat("a", 64)) + `; Path=/; HttpOnly"] does not match ^lantern_device=[0-9a-f]{64};.*; Secure$`,
	}
	if !reflect.DeepEqual(got.Differences, want) || len(got.Known) != 1 {
		t.Fatalf("got %q known %q", got.Differences, got.Known)
	}
	missing := runOne(t, file, status(403, "application/json", "ETag", `"x"`), status(200, "application/json"))
	if len(missing.Differences) != 2 {
		t.Fatalf("an absent cookie and an absent known difference passed: %q", missing.Differences)
	}
}

func TestRedactionCoversTokensURLsNestedValuesAndRows(t *testing.T) {
	secret := "0123456789abcdef0123456789abcdef"
	file := `{"headers":[{"name":"X-Emby-Token"},{"name":"Location"},{"name":"Authorization"}],"requests":[{"path":"/"}]}`
	left := fixed("application/json", `{"session":{"token":"`+secret+`"},"name":"a"}`, "X-Emby-Token", secret, "Location", "/web?api_key="+secret, "Authorization", secret)
	right := fixed("application/json", `{"session":null,"profile":{"accessToken":"`+secret+`b"},"name":"b"}`, "X-Emby-Token", secret+"x", "Location", "/web?api_key="+secret+"x", "Authorization", secret+"y")
	result := runOne(t, file, left, right)
	nested := runOne(t, `{"requests":[{"path":"/"}]}`, fixed("application/json", `{"list":[{"apiKey":"`+secret+`"}]}`), fixed("application/json", `{"list":{"apiKey":"`+secret+`"}}`))
	var out bytes.Buffer
	Print(&out, []Result{result, nested}, "http://127.0.0.1:1", "http://127.0.0.1:2")
	for _, line := range diffTables(RowRule{Table: "devices"}, table{columns: []string{"token", "pin_hash", "label"}, rows: [][]any{{secret, "h1", "TV"}}}, table{columns: []string{"token", "pin_hash", "label"}, rows: [][]any{{secret + "z", "h2", "Box"}}}) {
		out.WriteString(line + "\n")
	}
	printed := out.String()
	if strings.Contains(printed, secret) || strings.Contains(printed, "h1") {
		t.Fatalf("printed output leaks a secret:\n%s", printed)
	}
	for _, kept := range []string{"/web?api_key=<redacted", `row 1 token: <redacted> vs <redacted>`, `row 1 label: text "TV" vs text "Box"`} {
		if !strings.Contains(printed, kept) {
			t.Fatalf("printed output lost %q:\n%s", kept, printed)
		}
	}
}

func streamed(body string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp2t")
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		_, _ = w.Write([]byte(body))
	})
}

func TestResponseFramingIsComparedWithoutAHeaderRule(t *testing.T) {
	file := `{"requests":[{"path":"/","compare":"bytes"}]}`
	for _, body := range []string{"", "x", strings.Repeat("y", 65536)} {
		got := runOne(t, file, streamed(body), fixed("video/mp2t", body, "Content-Length", strconv.Itoa(len(body))))
		if want := []string{"framing: a=transfer-encoding chunked b=content-length"}; !reflect.DeepEqual(got.Differences, want) {
			t.Fatalf("%d bytes: a length against a chunked body passed: %q", len(body), got.Differences)
		}
		if same := runOne(t, file, streamed(body), streamed(body)); len(same.Differences) != 0 {
			t.Fatalf("%d bytes: identical framing differed: %q", len(body), same.Differences)
		}
	}
	head := `{"requests":[{"method":"HEAD","path":"/","compare":"bytes"}]}`
	if got := runOne(t, head, streamed("x"), streamed("x")); len(got.Differences) != 0 {
		t.Fatalf("HEAD: %q", got.Differences)
	}
	known := `{"requests":[{"path":"/","compare":"bytes","knownDifferences":[{"header":"framing","reason":"deliberate"}]}]}`
	if got := runOne(t, known, streamed("x"), fixed("video/mp2t", "x")); len(got.Differences) != 0 || len(got.Known) != 1 {
		t.Fatalf("a known framing difference: %q %q", got.Differences, got.Known)
	}
	if got := runOne(t, known, streamed("x"), streamed("x")); len(got.Differences) != 1 {
		t.Fatalf("a known framing difference that stopped happening passed: %q", got.Differences)
	}
}
