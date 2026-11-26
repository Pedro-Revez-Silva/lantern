package parity

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"lantern/internal/store/storetest"
)

type bodyEcho struct {
	status int
}

func (e bodyEcho) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	w.Header().Set("Content-Type", "text/plain")
	w.WriteHeader(e.status)
	io.WriteString(w, strconv.FormatInt(r.ContentLength, 10)+" "+strconv.Itoa(len(body))+" "+strings.Join(r.TransferEncoding, ","))
}

func runOne(t *testing.T, file string, left, right http.Handler) Result {
	t.Helper()
	spec, err := Load(strings.NewReader(file), nil)
	if err != nil {
		t.Fatal(err)
	}
	serverA, serverB := httptest.NewServer(left), httptest.NewServer(right)
	defer serverA.Close()
	defer serverB.Close()
	a, _ := NewTarget("a", serverA.URL)
	b, _ := NewTarget("b", serverB.URL)
	return Run(context.Background(), spec, a, b)[0]
}

func TestExpectedStatusesPerSide(t *testing.T) {
	file := `{"requests":[{"method":"POST","path":"/","statusA":403,"statusB":200}]}`
	if got := runOne(t, file, bodyEcho{403}, bodyEcho{200}); len(got.Differences) != 0 {
		t.Fatalf("expected statuses were reported: %q", got.Differences)
	}
	if got := runOne(t, file, bodyEcho{200}, bodyEcho{200}); len(got.Differences) != 1 {
		t.Fatalf("a wrong status passed: %q", got.Differences)
	}
	if _, err := Load(strings.NewReader(`{"requests":[{"path":"/","statusA":403}]}`), nil); err == nil {
		t.Fatal("statusA without statusB was accepted")
	}
}

func TestBodiesArePaddedAndChunked(t *testing.T) {
	cases := map[string]string{
		`{"requests":[{"method":"POST","path":"/","json":{"a":1},"padTo":20,"compare":"bytes"}]}`:    "20 20 ",
		`{"requests":[{"method":"POST","path":"/","body":"abc","chunked":true,"compare":"bytes"}]}`:  "-1 3 chunked",
		`{"requests":[{"method":"POST","path":"/","bodyBase64":"/w==","compare":"bytes"}]}`:          "1 1 ",
		`{"requests":[{"method":"POST","path":"/","padTo":16385,"chunked":true,"compare":"bytes"}]}`: "-1 16385 chunked",
	}
	for file, want := range cases {
		var seen string
		capture := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			body, _ := io.ReadAll(r.Body)
			seen = strconv.FormatInt(r.ContentLength, 10) + " " + strconv.Itoa(len(body)) + " " + strings.Join(r.TransferEncoding, ",")
		})
		runOne(t, file, capture, capture)
		if seen != want {
			t.Errorf("%s: the server saw %q, want %q", file, seen, want)
		}
	}
}

func TestRowsAreComparedWithIgnoredColumnsReducedToNullness(t *testing.T) {
	pathA, pathB := storetest.NewDatabase(t), storetest.NewDatabase(t)
	for i, path := range []string{pathA, pathB} {
		db := storetest.Raw(t, path)
		storetest.Exec(t, db, "INSERT INTO settings (key, value) VALUES ('same', 'v'), ('stamp', ?)", strconv.Itoa(i))
		storetest.Exec(t, db, "INSERT INTO accounts (id, username, name, password, request_limit, created_at) VALUES ('a', 'u', 'n', 'p', ?, '2026-11-26 10:00:00')", 20+i)
	}
	rules := []RowRule{
		{Table: "settings", OrderBy: []string{"key"}, Ignore: []string{"value"}},
		{Table: "accounts", OrderBy: []string{"id"}},
	}
	results, err := CompareRows(context.Background(), pathA, pathB, rules)
	if err != nil {
		t.Fatal(err)
	}
	if len(results[0].Differences) != 0 {
		t.Fatalf("ignored values were compared: %q", results[0].Differences)
	}
	if len(results[1].Differences) != 1 || !strings.Contains(results[1].Differences[0], "request_limit: integer 20 vs integer 21") {
		t.Fatalf("accounts: %q", results[1].Differences)
	}
	if _, err := CompareRows(context.Background(), pathA, filepath.Join(t.TempDir(), "absent.sqlite"), rules); err == nil {
		t.Fatal("a missing database was accepted")
	}
	if problems := prepareRows([]RowRule{{Table: "settings; DROP TABLE x", OrderBy: []string{"key"}}}); len(problems) == 0 {
		t.Fatal("a table name with SQL in it was accepted")
	}
}
