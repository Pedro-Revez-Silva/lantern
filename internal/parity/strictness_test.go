package parity

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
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
		"body items.*.id: required by a match rule, but missing on b",
	}
	if !reflect.DeepEqual(got.Differences, want) {
		t.Fatalf("got %q\nwant %q", got.Differences, want)
	}
	both := runOne(t, file, fixed("application/json", `{}`), fixed("application/json", `{}`))
	if len(both.Differences) != 4 {
		t.Fatalf("a field missing on both sides passed: %q", both.Differences)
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
	if err := GuardWrites(ctx, writes, same, elsewhere, "", ""); err != nil {
		t.Fatalf("two servers: %v", err)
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
