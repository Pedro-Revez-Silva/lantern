package routes

import (
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/scrypt"
	"lantern/internal/api"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/origin"
	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

const (
	jellyfinTestServer = "11111111111111111111111111111111"
	jellyfinTestToken  = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	jellyfinTestKey    = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
)

type compatFixture struct {
	db     *sql.DB
	store  *store.Store
	kernel *api.Kernel
	router *api.Router
}

func newCompatFixture(t *testing.T) *compatFixture {
	t.Helper()
	return newCompatFixtureWithMedia(t, media.Options{})
}

func newCompatFixtureWithMedia(t *testing.T, options media.Options) *compatFixture {
	t.Helper()
	path := storetest.NewDatabase(t)
	raw := storetest.Raw(t, path)
	storetest.CreateFirstUseTables(t, raw)
	secret, err := scrypt.Key([]byte("invented jellyfin password"), []byte("fixture-salt"), 16384, 8, 1, 64)
	if err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, raw, `CREATE TABLE jellyfin_compat_aliases (alias TEXT PRIMARY KEY, kind TEXT NOT NULL,
		native_id TEXT NOT NULL, UNIQUE(kind,native_id))`)
	storetest.Exec(t, raw, `CREATE TABLE jellyfin_compat_devices (device_token TEXT PRIMARY KEY REFERENCES devices(token) ON DELETE CASCADE ON UPDATE CASCADE,
		key_id TEXT UNIQUE NOT NULL, kind TEXT NOT NULL, profile_id TEXT NOT NULL REFERENCES profiles(id), account_id TEXT NOT NULL
		REFERENCES accounts(id), client TEXT NOT NULL, device_name TEXT NOT NULL, device_id TEXT NOT NULL,
		app_version TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen_at INTEGER, capabilities TEXT NOT NULL DEFAULT '{}')`)
	storetest.Exec(t, raw, `CREATE TABLE jellyfin_compat_quick_connect (
  secret_hash TEXT PRIMARY KEY,code TEXT UNIQUE,client TEXT,device_name TEXT,device_id TEXT,app_version TEXT,
  created_at INTEGER,expires_at INTEGER,profile_id TEXT,account_id TEXT,approved_at INTEGER)`)
	storetest.Exec(t, raw, `CREATE TABLE jellyfin_compat_display_preferences (
		profile_id TEXT NOT NULL REFERENCES profiles(id), preference_id TEXT NOT NULL, client TEXT NOT NULL,
		value TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(profile_id,preference_id,client))`)
	storetest.Exec(t, raw, "INSERT INTO accounts(id,username,name,password) VALUES ('home','home','Home',?)", "scrypt:fixture-salt:"+hex.EncodeToString(secret))
	storetest.Exec(t, raw, "INSERT INTO profiles(id,account_id,name,avatar,age_limit,is_manager) VALUES ('viewer','home','Viewer','amber',12,1)")
	token := api.Digest(jellyfinTestToken)
	storetest.Exec(t, raw, "INSERT INTO devices(token,active_profile_id,expires_at) VALUES (?,'viewer',?)", token, now+sessionDuration)
	storetest.Exec(t, raw, "INSERT INTO device_accounts(device_token,account_id) VALUES (?,'home')", token)
	storetest.Exec(t, raw, "INSERT INTO account_sessions (id,device_token,account_id,created_at,last_seen_at,expires_at) VALUES ('grant',?,'home',?,?,?)", token, now, now, now+sessionDuration)
	storetest.Exec(t, raw, "INSERT INTO jellyfin_compat_devices VALUES (?,?,'session','viewer','home','Fixture','Fixture','fixture','1',?,?,'{}')", token, jellyfinTestKey, now, now)
	db, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	kernel := api.NewKernel(api.Options{Store: db, Clock: func() time.Time { return time.UnixMilli(now) },
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)), Origin: func(*http.Request) origin.Origin {
			return origin.Origin{Host: "lantern.test", Scheme: "https"}
		}})
	t.Cleanup(kernel.Close)
	env := nodeenv.Options{Compat: nodeenv.Compat{Defined: true, Enabled: "on", ServerID: jellyfinTestServer}, Media: options}
	router, disabled, err := api.NewRouter(t.Context(), kernel, []api.Route{jellyfinRoute(env)}, api.Selection{Groups: []string{"jellyfin"}})
	if err != nil || len(disabled) != 0 {
		t.Fatalf("ready route: %v %v", err, disabled)
	}
	return &compatFixture{db: raw, store: db, kernel: kernel, router: router}
}

func (f *compatFixture) send(method, path, token, body string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(method, path, strings.NewReader(body))
	request.Header.Set("Authorization", `MediaBrowser Client="Fixture",DeviceId="fixture"`)
	if token != "" {
		request.Header.Set("X-Emby-Token", token)
	}
	rec := httptest.NewRecorder()
	if handler, ok := f.router.Claim(request); ok {
		handler.ServeHTTP(rec, request)
	} else {
		rec.WriteHeader(http.StatusTeapot)
	}
	return rec
}

func jellyfinTestAlias(t *testing.T, f *compatFixture, kind, id string) string {
	t.Helper()
	alias := api.Digest("lantern-jellyfin-compat:v1\x00" + jellyfinTestServer + "\x00" + kind + "\x00" + id)[:32]
	storetest.Exec(t, f.db, "INSERT INTO jellyfin_compat_aliases VALUES (?,?,?)", alias, kind, id)
	return alias
}

func TestJellyfinNamedSelectionAndVerifiedOrigin(t *testing.T) {
	f := newCompatFixture(t)
	got := f.send("GET", "/Jellyfin//System/%49nfo/Public/", "", "")
	if got.Code != 200 || got.Header().Get("Access-Control-Allow-Origin") != "*" {
		t.Fatalf("discovery status %d: %s", got.Code, got.Body.String())
	}
	backslash := f.send("GET", `/System\Ping`, "", "")
	if backslash.Code != 200 || backslash.Body.String() != `"Lantern"` {
		t.Fatalf("backslash ping status %d: %s", backslash.Code, backslash.Body.String())
	}
	fragment := f.send("GET", "/System/Ping#ignored%ff?query=ignored", "", "")
	if fragment.Code != 200 || fragment.Body.String() != `"Lantern"` {
		t.Fatalf("fragment ping status %d: %s", fragment.Code, fragment.Body.String())
	}
	for _, path := range []string{`http://lantern.test/System\Ping`, "http://lantern.test/System/Ping#ignored"} {
		if got := f.send("GET", path, "", ""); got.Code != 200 || got.Body.String() != `"Lantern"` {
			t.Fatalf("%s status %d: %s", path, got.Code, got.Body.String())
		}
	}
	var data struct {
		LocalAddress        string
		WebSocketPortNumber int
	}
	verified := f.send("GET", "/Jellyfin/System/Info", jellyfinTestToken, "")
	if err := json.Unmarshal(verified.Body.Bytes(), &data); err != nil || verified.Code != 200 || data.LocalAddress != "https://lantern.test/jellyfin" || data.WebSocketPortNumber != 443 {
		t.Fatalf("verified origin status %d: %+v %v", verified.Code, data, err)
	}
	route := jellyfinRoute(nodeenv.Options{Compat: nodeenv.Compat{Defined: true, Enabled: "on", ServerID: jellyfinTestServer}})
	router, disabled, err := api.NewRouter(t.Context(), f.kernel, []api.Route{route}, api.Selection{All: true})
	_, claimed := router.Claim(httptest.NewRequest("GET", "/System/Ping", nil))
	if err != nil || claimed || len(disabled) != 1 || disabled[0].NotReady == "" {
		t.Fatalf("default route selection %v %v %v", err, claimed, disabled)
	}
}

func TestJellyfinScopedContentDoesNotHandBackOnStaleOrRenewingSessions(t *testing.T) {
	f := newCompatFixture(t)
	storetest.Exec(t, f.db, `INSERT INTO library_access_scopes(subject,subject_id,libraries,origin,revision,updated_at)
		VALUES ('profile','viewer','["kids"]','native',1,1)`)
	storetest.Exec(t, f.db, "INSERT INTO titles(id,name,kind,age_rating) VALUES ('show','Mixed series','series',10)")
	storetest.Exec(t, f.db, "INSERT INTO episodes VALUES ('visible','show',1,1,'Visible'),('hidden','show',1,2,'Hidden')")
	storetest.Exec(t, f.db, `INSERT INTO files(id,title_id,episode_id,path,mime,library_id) VALUES
		('safe','show','visible','/fixture/safe','video/mp4','kids'),
		('blocked','show','hidden','/fixture/blocked','video/mp4','movies')`)
	storetest.Exec(t, f.db, `INSERT INTO progress(profile_id,item_id,title_id,position,duration,completed,activity_order,updated_at)
		VALUES ('viewer','hidden','show',3,10,0,2,'2026-11-26 15:30:00')`)
	hidden := jellyfinTestAlias(t, f, "episode", "hidden")
	blocked := jellyfinTestAlias(t, f, "media-source", "blocked")
	user := jellyfinTestAlias(t, f, "user", "viewer")
	unknownVersion := jellyfinTestAlias(t, f, "media-version", "parts:unknown")
	for _, session := range []struct {
		kind         string
		seen, expiry int64
	}{
		{"session", now, now + sessionDuration},
		{"session", 0, now + sessionDuration},
		{"api-key", now, now + 1000},
	} {
		storetest.Exec(t, f.db, "UPDATE jellyfin_compat_devices SET kind=?,last_seen_at=?", session.kind, session.seen)
		storetest.Exec(t, f.db, "UPDATE devices SET expires_at=?", session.expiry)
		storetest.Exec(t, f.db, "UPDATE account_sessions SET expires_at=?", session.expiry)
		for _, path := range []string{
			"/Items/" + hidden, "/Jellyfin/Users/" + user + "/Items/" + hidden,
			"/Items/" + hidden + "/Intros", "/Items/" + hidden + "/LocalTrailers",
			"/Items/" + hidden + "/SpecialFeatures", "/MediaSegments/" + hidden,
			"/Items/" + hidden + "/Images/Primary", "/Items/" + blocked,
		} {
			if got := f.send("GET", path, jellyfinTestToken, ""); got.Code != 404 {
				t.Fatalf("%s (%+v) status %d: %s", path, session, got.Code, got.Body.String())
			}
		}
		for _, path := range []string{
			"/Items?Ids=" + hidden, "/Items?Recursive=true&Filters=IsResumable",
			"/UserItems/Resume", "/Shows/NextUp",
		} {
			got := f.send("GET", path, jellyfinTestToken, "")
			if got.Code != 200 || !strings.Contains(got.Body.String(), `"TotalRecordCount":0`) {
				t.Fatalf("%s (%+v) status %d: %s", path, session, got.Code, got.Body.String())
			}
		}
		if got := f.send("GET", "/Items/"+unknownVersion, jellyfinTestToken, ""); got.Code != 503 {
			t.Fatalf("unproven version: %d %s", got.Code, got.Body.String())
		}
	}
}

func TestJellyfinRefusalsAndRenderingFailuresLeaveIdentityUnchanged(t *testing.T) {
	f := newCompatFixture(t)
	token := api.Digest(jellyfinTestToken)
	storetest.Exec(t, f.db, "UPDATE profiles SET preferences='null' WHERE id='viewer'")
	storetest.Exec(t, f.db, "UPDATE jellyfin_compat_devices SET last_seen_at=0")
	storetest.Exec(t, f.db, "UPDATE account_sessions SET last_seen_at=0")
	for _, call := range []struct {
		method, path, body string
		status             int
	}{
		{"GET", "/System/Info?UserId=" + strings.Repeat("f", 32), "", 403},
		{"GET", "/Users/Me", "", 500},
		{"POST", "/Users/AuthenticateByName", `{"Username":"home","Pw":"invented jellyfin password"}`, 500},
	} {
		got := f.send(call.method, call.path, jellyfinTestToken, call.body)
		if got.Code != call.status {
			t.Fatalf("%s status %d: %s", call.path, got.Code, got.Body.String())
		}
	}
	for _, statement := range []string{
		"SELECT COUNT(*)=1 FROM devices WHERE token='" + token + "'",
		"SELECT COUNT(*)=1 AND MAX(last_seen_at)=0 FROM jellyfin_compat_devices",
		"SELECT COUNT(*)=1 AND MAX(last_seen_at)=0 FROM account_sessions",
		"SELECT COUNT(*)=0 FROM jellyfin_compat_aliases",
		"SELECT COUNT(*)=0 FROM identity_events",
	} {
		var ok bool
		if err := f.db.QueryRow(statement).Scan(&ok); err != nil || !ok {
			t.Fatalf("identity changed: %s: %v %v", statement, ok, err)
		}
	}
}

func TestJellyfinDoesNotTakeOverExistingLoginBucketsWhenTablesAppear(t *testing.T) {
	f := newCompatFixture(t)
	storetest.Exec(t, f.db, "ALTER TABLE jellyfin_compat_aliases RENAME TO pending_aliases")
	routes := []api.Route{jellyfinRoute(nodeenv.Options{Compat: nodeenv.Compat{Defined: true, Enabled: "on", ServerID: jellyfinTestServer}})}
	selection := api.Selection{Groups: []string{"jellyfin"}}
	router, disabled, err := api.NewRouter(t.Context(), f.kernel, routes, selection)
	if err != nil || len(disabled) != 1 || len(disabled[0].Missing) == 0 {
		t.Fatalf("startup group: %v %v", err, disabled)
	}
	storetest.Exec(t, f.db, "ALTER TABLE pending_aliases RENAME TO jellyfin_compat_aliases")
	request := httptest.NewRequest("GET", "/System/Ping", nil)
	if _, claimed := router.Claim(request); claimed {
		t.Fatal("the group claimed a request after Node initialized its schema")
	}
	restarted, disabled, err := api.NewRouter(t.Context(), f.kernel, routes, selection)
	if err != nil || len(disabled) != 0 {
		t.Fatalf("restarted group: %v %v", err, disabled)
	}
	if _, claimed := restarted.Claim(request); !claimed {
		t.Fatal("the restarted group did not claim a request")
	}
}

func TestJellyfinScopeFiltersCountDetailsAndImages(t *testing.T) {
	f := newCompatFixture(t)
	storetest.Exec(t, f.db, `INSERT INTO library_access_scopes(subject,subject_id,libraries,origin,revision,updated_at)
		VALUES ('profile','viewer','["kids"]','native',1,1)`)
	ids := map[string]string{}
	for _, row := range []struct {
		id, library string
		age         int
	}{
		{"allowed", "kids", 10}, {"too-old", "kids", 16}, {"other-library", "movies", 10},
	} {
		storetest.Exec(t, f.db, "INSERT INTO titles(id,name,kind,age_rating) VALUES (?,?,'movie',?)", row.id, row.id, row.age)
		storetest.Exec(t, f.db, "INSERT INTO files(id,title_id,path,mime,library_id) VALUES (?,?,?,'video/mp4',?)", "file-"+row.id, row.id, "/fixture/"+row.id, row.library)
		ids[row.id] = jellyfinTestAlias(t, f, "movie", row.id)
	}
	calls := []string{
		"/Items?Recursive=true",
		"/Items?Ids=" + ids["too-old"] + "," + ids["allowed"] + "," + ids["other-library"],
	}
	for _, path := range calls {
		rec := f.send("GET", path, jellyfinTestToken, "")
		var page struct {
			Items            []struct{ ID string }
			TotalRecordCount int
		}
		err := json.Unmarshal(rec.Body.Bytes(), &page)
		if rec.Code != 200 || err != nil || page.TotalRecordCount != 1 || len(page.Items) != 1 || page.Items[0].ID != ids["allowed"] {
			t.Fatalf("%s status %d: %s", path, rec.Code, rec.Body.String())
		}
	}
	for _, hidden := range []string{ids["too-old"], ids["other-library"]} {
		for _, path := range []string{"/Items/" + hidden + "?Fields=Overview", "/Items/" + hidden + "/Images/Primary"} {
			if rec := f.send("GET", path, jellyfinTestToken, ""); rec.Code != 404 {
				t.Fatalf("%s status %d: %s", path, rec.Code, rec.Body.String())
			}
		}
	}
}

func TestJellyfinLoginUsesLocalCredentialsWithMetadataImportConfigured(t *testing.T) {
	f := newCompatFixture(t)
	env := nodeenv.Load(func(name string) (string, bool) {
		switch name {
		case "LANTERN_JELLYFIN_IMPORT_URL":
			return "http://127.0.0.1:47929", true
		case "LANTERN_JELLYFIN_COMPAT":
			return "true", true
		case "LANTERN_JELLYFIN_COMPAT_SERVER_ID":
			return jellyfinTestServer, true
		default:
			return "", false
		}
	})
	router, disabled, err := api.NewRouter(t.Context(), f.kernel, []api.Route{jellyfinRoute(env)}, api.Selection{Groups: []string{"jellyfin"}})
	if err != nil || len(disabled) != 0 {
		t.Fatalf("ready route: %v %v", err, disabled)
	}
	f.router = router
	storetest.Exec(t, f.db, "CREATE TABLE jellyfin_migration_activations (account_id TEXT PRIMARY KEY, state TEXT NOT NULL)")
	storetest.Exec(t, f.db, "INSERT INTO jellyfin_migration_activations VALUES ('other','pending')")
	password, salt := newID(), newID()
	derived, err := scrypt.Key([]byte(password), []byte(salt), 16384, 8, 1, 64)
	if err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, f.db, "UPDATE accounts SET password=? WHERE id='home'", "scrypt:"+salt+":"+hex.EncodeToString(derived))
	body, err := json.Marshal(map[string]string{"Username": "home", "Pw": password})
	if err != nil {
		t.Fatal(err)
	}
	const path = "/Users/AuthenticateByName"
	if rec := f.send(http.MethodPost, path, "", string(body)); rec.Code != http.StatusOK {
		t.Fatalf("local sign-in returned %d", rec.Code)
	}
	var before, after int
	if err := f.db.QueryRow("SELECT COUNT(*) FROM jellyfin_compat_devices").Scan(&before); err != nil {
		t.Fatal(err)
	}
	const activation = "INSERT INTO jellyfin_migration_activations VALUES ('home','pending')"
	rec := compatWriteRace(t, f, activation, func() *httptest.ResponseRecorder {
		return f.send(http.MethodPost, path, "", string(body))
	})
	if rec.Code != http.StatusServiceUnavailable || rec.Header().Get("Retry-After") != "1" {
		t.Fatalf("activation during sign-in returned %d", rec.Code)
	}
	request := httptest.NewRequest(http.MethodPost, path, strings.NewReader(string(body)))
	if _, claimed := f.router.Claim(request); claimed {
		t.Fatal("login for a pending activation was not handed back")
	}
	remaining, err := io.ReadAll(request.Body)
	if err != nil || string(remaining) != string(body) {
		t.Fatal("login body was not preserved for hand-back")
	}
	if err := f.db.QueryRow("SELECT COUNT(*) FROM jellyfin_compat_devices").Scan(&after); err != nil || after != before {
		t.Fatalf("activation changed the number of issued devices from %d to %d: %v", before, after, err)
	}
}

func TestJellyfinLoginRechecksNewPINInsideItsTransaction(t *testing.T) {
	f := newCompatFixture(t)
	change := "UPDATE profiles SET pin='new-pin' WHERE id='viewer'"
	rec := compatWriteRace(t, f, change, func() *httptest.ResponseRecorder {
		return f.send("POST", "/Users/AuthenticateByName", "", `{"Username":"home","Pw":"invented jellyfin password"}`)
	})
	if rec.Code != 401 || !strings.Contains(rec.Body.String(), "protected by a PIN") {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	var count int
	if err := f.db.QueryRow("SELECT COUNT(*) FROM jellyfin_compat_devices").Scan(&count); err != nil || count != 1 {
		t.Fatalf("issued device count: %v %d", err, count)
	}
}

func TestJellyfinPreferencesRecheckRevocationInsideTheWrite(t *testing.T) {
	f := newCompatFixture(t)
	change := "DELETE FROM device_accounts WHERE device_token='" + api.Digest(jellyfinTestToken) + "'"
	rec := compatWriteRace(t, f, change, func() *httptest.ResponseRecorder {
		return f.send("POST", "/DisplayPreferences/client", jellyfinTestToken, `{"SortBy":"DateCreated"}`)
	})
	if rec.Code != 401 {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	var count int
	if err := f.db.QueryRow("SELECT COUNT(*) FROM jellyfin_compat_display_preferences").Scan(&count); err != nil || count != 0 {
		t.Fatalf("preference row count: %v %d", err, count)
	}
}

func TestJellyfinFavoritesRecheckRatingInsideTheWrite(t *testing.T) {
	f := newCompatFixture(t)
	storetest.Exec(t, f.db, "INSERT INTO titles(id,name,kind,age_rating) VALUES ('movie','Movie','movie',8)")
	alias := jellyfinTestAlias(t, f, "movie", "movie")
	rec := compatWriteRace(t, f, "UPDATE titles SET age_rating=16 WHERE id='movie'", func() *httptest.ResponseRecorder {
		return f.send("POST", "/UserFavoriteItems/"+alias, jellyfinTestToken, "")
	})
	if rec.Code != 404 {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	var count int
	if err := f.db.QueryRow("SELECT COUNT(*) FROM favorites").Scan(&count); err != nil || count != 0 {
		t.Fatalf("favorite row count: %v %d", err, count)
	}
}

func compatWriteRace(t *testing.T, f *compatFixture, statement string, request func() *httptest.ResponseRecorder) *httptest.ResponseRecorder {
	t.Helper()
	holder, err := f.db.Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer holder.Close()
	storetest.ExecConn(t, holder, "BEGIN IMMEDIATE")
	defer holder.ExecContext(t.Context(), "ROLLBACK")
	storetest.ExecConn(t, holder, statement)
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- request() }()
	deadline := time.After(3 * time.Second)
	check := time.NewTicker(time.Millisecond)
	defer check.Stop()
wait:
	for {
		select {
		case early := <-done:
			t.Fatalf("request finished before the write: %d %s", early.Code, early.Body.String())
		case <-deadline:
			t.Fatal("request never waited for its write")
		case <-check.C:
			if writeSlotTaken(&fixture{store: f.store}) {
				break wait
			}
		}
	}
	storetest.ExecConn(t, holder, "COMMIT")
	select {
	case answer := <-done:
		return answer
	case <-deadline:
		t.Fatal("write did not finish after releasing the lock")
		return nil
	}
}

func TestJellyfinSortNameUsesLanternOrderBeforePaging(t *testing.T) {
	f := newCompatFixture(t)
	for _, film := range []struct {
		id, name string
		year     int
	}{
		{"zulu", "Zulu", 2000}, {"accented", "Éclair", 2000}, {"later", "Éclair", 2001},
	} {
		storetest.Exec(t, f.db, "INSERT INTO titles(id,name,kind,age_rating,year) VALUES (?,?,'movie',7,?)", film.id, film.name, film.year)
		storetest.Exec(t, f.db, "INSERT INTO files(id,title_id,path,mime) VALUES (?,?,?,'video/mp4')", film.id, film.id, "/fixture/"+film.id)
	}
	for _, tc := range []struct {
		query string
		name  string
		year  int
	}{
		{"", "Éclair", 2000},
		{"&SortBy=SortName,ProductionYear&SortOrder=Ascending,Descending", "Éclair", 2001},
		{"&SortBy=ProductionYear,SortName&SortOrder=Ascending,Descending", "Zulu", 2000},
		{"&SortBy=SortName&SortOrder=Descending&StartIndex=1", "Éclair", 2000},
	} {
		t.Run(tc.query, func(t *testing.T) {
			response := f.send("GET", "/Items?Recursive=true&Limit=1"+tc.query, jellyfinTestToken, "")
			var body struct {
				Items []struct {
					Name           string
					ProductionYear int
				}
				TotalRecordCount int
			}
			if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil || response.Code != 200 {
				t.Fatalf("got %d %s (%v)", response.Code, response.Body.String(), err)
			}
			if body.TotalRecordCount != 3 || len(body.Items) != 1 || body.Items[0].Name != tc.name || body.Items[0].ProductionYear != tc.year {
				t.Errorf("got %+v, want one item %s (%d) with total 3", body, tc.name, tc.year)
			}
		})
	}
}

func newScopedCompatMediaFixture(t *testing.T) (*compatFixture, string) {
	t.Helper()
	root := t.TempDir()
	for _, library := range []string{"kids", "movies"} {
		if err := os.Mkdir(filepath.Join(root, library), 0700); err != nil {
			t.Fatal(err)
		}
	}
	libraries := fmt.Sprintf(`[{"id":"kids","name":"Kids","kind":"mixed","path":%q},{"id":"movies","name":"Movies","kind":"mixed","path":%q}]`,
		filepath.Join(root, "kids"), filepath.Join(root, "movies"))
	f := newCompatFixtureWithMedia(t, media.Options{Libraries: libraries})
	storetest.Exec(t, f.db, `INSERT INTO library_access_scopes(subject,subject_id,libraries,origin,revision,updated_at)
		VALUES ('profile','viewer','["kids"]','native',1,1)`)
	return f, root
}

func addCompatMediaFile(t *testing.T, f *compatFixture, root, library, id, title string, episode any) {
	t.Helper()
	path := filepath.Join(root, library, id+".mp4")
	if err := os.WriteFile(path, []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, f.db, `INSERT INTO files(id,title_id,episode_id,path,mime,duration,resolution,library_id)
		VALUES (?,?,?,?,'video/mp4',90,'720p',?)`, id, title, episode, path, library)
}

func TestJellyfinResumeSerializesTheNodePlayedPercentage(t *testing.T) {
	f, root := newScopedCompatMediaFixture(t)
	storetest.Exec(t, f.db, "INSERT INTO titles(id,name,kind,age_rating) VALUES ('show','Show','series',7)")
	storetest.Exec(t, f.db, "INSERT INTO episodes VALUES ('episode','show',1,1,'Episode')")
	addCompatMediaFile(t, f, root, "kids", "file", "show", "episode")
	storetest.Exec(t, f.db, `INSERT INTO progress(profile_id,item_id,title_id,position,duration,activity_order)
		VALUES ('viewer','episode','show',15,90,1)`)
	response := f.send("GET", "/UserItems/Resume?Limit=2", jellyfinTestToken, "")
	var page struct {
		Items []struct {
			UserData struct{ PlayedPercentage json.RawMessage }
		}
	}
	if err := json.Unmarshal(response.Body.Bytes(), &page); err != nil || response.Code != 200 || len(page.Items) != 1 {
		t.Fatalf("got %d %s (%v)", response.Code, response.Body.String(), err)
	}
	if got := string(page.Items[0].UserData.PlayedPercentage); got != "16.666666666666664" {
		t.Errorf("played percentage was %s", got)
	}
}

func jellyfinPageNames(t *testing.T, f *compatFixture, path string, total int) []string {
	t.Helper()
	response := f.send("GET", path, jellyfinTestToken, "")
	var page struct {
		Items            []struct{ Name string }
		TotalRecordCount int
	}
	if err := json.Unmarshal(response.Body.Bytes(), &page); err != nil || response.Code != 200 || page.TotalRecordCount != total {
		t.Fatalf("%s: got %d %s (%v), want total %d", path, response.Code, response.Body.String(), err, total)
	}
	names := make([]string, 0, len(page.Items))
	for _, item := range page.Items {
		names = append(names, item.Name)
	}
	return names
}

func TestJellyfinScopedResumeAndNextUpPageTiedActivity(t *testing.T) {
	f, root := newScopedCompatMediaFixture(t)
	for _, show := range []struct {
		id, library string
		age         int
	}{
		{"z", "kids", 7}, {"a", "kids", 7}, {"age-excluded", "kids", 18}, {"library-excluded", "movies", 7},
	} {
		storetest.Exec(t, f.db, "INSERT INTO titles(id,name,kind,age_rating) VALUES (?,?,'series',?)", show.id, show.id, show.age)
		episode := "episode-" + show.id
		storetest.Exec(t, f.db, "INSERT INTO episodes VALUES (?,?,1,1,?)", episode, show.id, episode)
		addCompatMediaFile(t, f, root, show.library, "file-"+show.id, show.id, episode)
		storetest.Exec(t, f.db, `INSERT INTO progress(profile_id,item_id,title_id,position,duration,activity_order,updated_at)
			VALUES ('viewer',?,?,15,90,1,'2026-11-26 15:30:00')`, episode, show.id)
	}
	for _, tc := range []struct {
		path string
		want []string
	}{
		{"/UserItems/Resume", []string{"episode-z", "episode-a"}},
		{"/Shows/NextUp", []string{"episode-a", "episode-z"}},
	} {
		t.Run(tc.path, func(t *testing.T) {
			for i, name := range tc.want {
				path := fmt.Sprintf("%s?Limit=1&StartIndex=%d", tc.path, i)
				if got := jellyfinPageNames(t, f, path, 2); !slices.Equal(got, []string{name}) {
					t.Errorf("%s: got %v, want %s", path, got, name)
				}
			}
		})
	}
}

func TestJellyfinNextUpRanksOnlyActivityFromAllowedEpisodes(t *testing.T) {
	f, root := newScopedCompatMediaFixture(t)
	storetest.Exec(t, f.db, "INSERT INTO titles(id,name,kind,age_rating) VALUES ('started','Started','series',7)")
	storetest.Exec(t, f.db, "INSERT INTO episodes VALUES ('started-1','started',1,1,'Continue here')")
	addCompatMediaFile(t, f, root, "kids", "started", "started", "started-1")
	storetest.Exec(t, f.db, "INSERT INTO progress(profile_id,item_id,title_id,position,duration,activity_order) VALUES ('viewer','started-1','started',15,90,1)")
	for i := 0; i < 100; i++ {
		series := fmt.Sprintf("mixed-%03d", i)
		allowed, excluded := series+"-allowed", series+"-excluded"
		storetest.Exec(t, f.db, "INSERT INTO titles(id,name,kind,age_rating) VALUES (?,?,'series',7)", series, series)
		storetest.Exec(t, f.db, "INSERT INTO episodes VALUES (?,?,1,1,'Allowed'),(?,?,1,2,'Excluded')", allowed, series, excluded, series)
		addCompatMediaFile(t, f, root, "kids", allowed, series, allowed)
		addCompatMediaFile(t, f, root, "movies", excluded, series, excluded)
		storetest.Exec(t, f.db, "INSERT INTO progress(profile_id,item_id,title_id,position,duration,activity_order) VALUES ('viewer',?,?,15,90,?)", excluded, series, i+2)
	}
	if got := jellyfinPageNames(t, f, "/Shows/NextUp?Limit=5", 1); !slices.Equal(got, []string{"Continue here"}) {
		t.Errorf("got %v, want only the episode with visible activity", got)
	}
}

func TestJellyfinOwnsLiveTVRefusals(t *testing.T) {
	f := newCompatFixture(t)
	for _, tc := range []struct {
		method, path string
		status       int
	}{
		{"GET", "/jellyfin/LiveTv/Channels", 501},
		{"GET", "/jellyfin/LiveTv/Programs?ChannelIds=7", 501},
		{"GET", "/jellyfin/LiveTv/Programs/Recommended", 501},
		{"GET", "/jellyfin/Channels/1/Items", 501},
		{"POST", "/jellyfin/LiveStreams/Open", 501},
		{"DELETE", "/jellyfin/LiveStreams/Close", 501},
		{"GET", "/Videos/7/live.m3u8", 501},
		{"HEAD", "/jellyfin/LiveTv/Channels/7", 501},
		{"OPTIONS", "/jellyfin/LiveTv/Programs", 204},
	} {
		res := f.send(tc.method, tc.path, "", "")
		if res.Code != tc.status || res.Header().Get("Access-Control-Allow-Origin") != "*" || res.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s %s = %d, %v", tc.method, tc.path, res.Code, res.Header())
		}
		if tc.status == 204 || tc.method == "HEAD" {
			if res.Body.Len() != 0 {
				t.Fatalf("%s %s sent a body %s", tc.method, tc.path, res.Body.String())
			}
			continue
		}
		if res.Header().Get("Content-Type") != "application/problem+json; charset=utf-8" ||
			!strings.Contains(res.Body.String(), "Lantern’s Jellyfin-compatible API does not provide this feature.") {
			t.Fatalf("%s %s = %v %s", tc.method, tc.path, res.Header(), res.Body.String())
		}
	}
}
