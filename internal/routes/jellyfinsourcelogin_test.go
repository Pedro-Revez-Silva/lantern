package routes

import (
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"

	"lantern/internal/api"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
)

const sourceFixtureServer = "b9ac28375c8a4044b48543db84ca7890"
const sourceFixtureUser = "72f41f725bcd46d89f8a7a22ceb99c17"

func sourceLoginSchema(t *testing.T, f *fixture) {
	t.Helper()
	storetest.Exec(t, f.raw, "CREATE TABLE IF NOT EXISTS external_identities (source TEXT,server_id TEXT,kind TEXT,external_id TEXT,native_id TEXT,created_at INTEGER,PRIMARY KEY(source,server_id,kind,external_id))")
	storetest.Exec(t, f.raw, "CREATE TABLE IF NOT EXISTS jellyfin_migrations (id TEXT PRIMARY KEY)")
	storetest.Exec(t, f.raw, "CREATE TABLE IF NOT EXISTS jellyfin_migration_activations (account_id TEXT PRIMARY KEY,profile_id TEXT,server_id TEXT,source_user_id TEXT,source_name TEXT,state TEXT,sentinel TEXT,migration_id TEXT,created_at INTEGER,claimed_at INTEGER)")
}

func TestJellyfinFirstSignInBindsOnceAndUsesLocalPasswordOnReturn(t *testing.T) {
	password, token := randomHex(16), randomHex(16)+"/ ?"
	var mu sync.Mutex
	var countAuth, countLogout int
	var authorization string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.URL.Path == "/fixture/Users/AuthenticateByName" && r.Method == "POST":
			countAuth++
			authorization = r.Header.Get("Authorization")
			if !regexp.MustCompile(`^MediaBrowser Client="Lantern migration", Device="Lantern", DeviceId="[a-f0-9]{32}", Version="0\.1\.0"$`).MatchString(authorization) || r.Header.Get("Content-Type") != "application/json" {
				t.Error("authentication request did not use the legacy headers")
			}
			var submitted struct{ Username, Pw string }
			if json.NewDecoder(r.Body).Decode(&submitted) != nil || submitted.Pw != password || submitted.Username != "Example" {
				t.Error("authentication request did not preserve the submitted credentials")
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"User":        map[string]string{"Name": "Source Household", "Id": sourceFixtureUser},
				"ServerId":    sourceFixtureServer,
				"AccessToken": token,
			})
		case r.URL.Path == "/fixture/Sessions/Logout" && r.Method == "POST":
			countLogout++
			if r.Header.Get("Authorization") != authorization+`, Token="`+credentialTokenEscape(token)+`"` || r.ContentLength != 0 {
				t.Error("logout did not end the acquired source session")
			}
			w.WriteHeader(204)
		default:
			t.Error("unexpected outbound request")
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(upstream.Close)

	f := newFixtureWith(t, nodeenv.Options{Standalone: true, JellyfinURL: upstream.URL + "/fixture/"})
	sourceLoginSchema(t, f)
	data, _ := json.Marshal(map[string]string{"username": " Example ", "password": password})
	for range 2 {
		code, body := f.send("POST", "/api/auth/login", "", string(data))
		if code != 200 || !strings.Contains(body, "\"name\":\"Source Household\"") {
			t.Fatalf("first or local sign-in returned %d", code)
		}
	}
	var id, name, stored, marker, server, remote, avatar string
	var admin int
	err := f.raw.QueryRow(`SELECT a.id,a.name,a.password,a.external_id,a.is_admin,x.server_id,x.external_id,p.avatar
		FROM accounts a JOIN profiles p ON p.account_id=a.id JOIN external_identities x ON x.native_id=p.id
		WHERE a.username='example'`).Scan(&id, &name, &stored, &marker, &admin, &server, &remote, &avatar)
	if err != nil || name != "Source Household" || !strings.HasPrefix(stored, "scrypt:") ||
		marker != api.Digest(upstream.URL+"/fixture")+":"+sourceFixtureUser || admin != 0 ||
		server != sourceFixtureServer || remote != sourceFixtureUser || avatar != "amber" {
		t.Fatal("account creation did not preserve the legacy binding")
	}
	mu.Lock()
	defer mu.Unlock()
	if countAuth != 1 || countLogout != 1 {
		t.Fatal("native retry made a source call")
	}
}

func TestJellyfinFirstSignInSerializesCompetingBindings(t *testing.T) {
	for _, canonical := range []bool{false, true} {
		t.Run(map[bool]string{true: "canonical", false: "legacy"}[canonical], func(t *testing.T) {
			auth := make(chan struct{})
			var sent sync.Once
			var mu sync.Mutex
			var requests int
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/Users/AuthenticateByName" {
					w.WriteHeader(404)
					return
				}
				_, _ = io.Copy(io.Discard, r.Body)
				mu.Lock()
				requests++
				if requests == 2 {
					sent.Do(func() { close(auth) })
				}
				mu.Unlock()
				select {
				case <-auth:
				case <-r.Context().Done():
					return
				}
				user := map[string]string{"Id": "legacy-upstream-id"}
				if canonical {
					user["ServerId"], user["Id"] = sourceFixtureServer, sourceFixtureUser
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"User": user})
			}))
			t.Cleanup(upstream.Close)
			f := newFixtureWith(t, nodeenv.Options{Standalone: true, JellyfinURL: upstream.URL})
			sourceLoginSchema(t, f)
			pass := randomHex(16)
			type reply struct {
				status int
				body   string
			}
			replies := make(chan reply, 2)
			for _, name := range []string{"left", "right"} {
				go func() {
					data, _ := json.Marshal(map[string]string{"username": name, "password": pass})
					status, body := f.send("POST", "/api/auth/login", "", string(data))
					replies <- reply{status, body}
				}()
			}
			a, b := <-replies, <-replies
			if a.status == 409 {
				a, b = b, a
			}
			if a.status != 200 || b.status != 409 || !strings.Contains(b.body, "Jellyfin account") {
				t.Fatalf("competing logins returned %d and %d", a.status, b.status)
			}
			if count(t, f, "SELECT count(*) FROM accounts WHERE external_id IS NOT NULL") != 1 ||
				count(t, f, "SELECT count(*) FROM identity_events WHERE kind='signed-in'") != 1 {
				t.Fatal("competing logins changed more than one household")
			}
		})
	}
}

func TestJellyfinPendingActivationClaimsTheExistingBrowserAccount(t *testing.T) {
	password, apiKey := randomHex(16), randomHex(16)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/review/Users/AuthenticateByName" {
			t.Error("unexpected source request")
			w.WriteHeader(404)
			return
		}
		var supplied struct{ Username, Pw string }
		if r.Header.Get("Accept") != "application/json" || json.NewDecoder(r.Body).Decode(&supplied) != nil ||
			supplied.Username != "Original Source Name" || supplied.Pw != password {
			t.Error("pending activation did not prove the configured source identity")
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"User":     map[string]string{"Id": sourceFixtureUser},
			"ServerId": sourceFixtureServer,
		})
	}))
	t.Cleanup(upstream.Close)
	root := t.TempDir()
	library := filepath.Join(root, "film")
	if err := os.Mkdir(library, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("LANTERN_JELLYFIN_IMPORT_URL", upstream.URL+"/review")
	t.Setenv("LANTERN_JELLYFIN_IMPORT_API_KEY", apiKey)
	t.Setenv("LANTERN_JELLYFIN_IMPORT_LIBRARIES", `[{"library":"media","path":"/source"}]`)
	f := newFixtureWith(t, nodeenv.Options{Standalone: true, Media: media.Options{MediaRoot: library, PlaybackCacheRoot: root + "/cache", LiveCacheRoot: root + "/live"}})
	sourceLoginSchema(t, f)
	sentinel := "jellyfin-migration-pending:" + randomHex(16)
	storetest.Exec(t, f.raw, "UPDATE accounts SET password=? WHERE id='home'", sentinel)
	storetest.Exec(t, f.raw, "UPDATE profiles SET pin=NULL WHERE id='owner'")
	storetest.Exec(t, f.raw, "INSERT INTO jellyfin_migration_activations VALUES ('home','owner',?,?,'Original Source Name','pending',?,'move',0,NULL)", sourceFixtureServer, sourceFixtureUser, sentinel)

	route := "/api/auth/login"
	fields := map[string]string{"username": "owner", "password": password}

	data, _ := json.Marshal(fields)
	status, body := f.send("POST", route, "", string(data))
	if status != 200 {
		t.Fatalf("pending claim returned %d %s", status, body)
	}
	if count(t, f, "SELECT count(*) FROM jellyfin_migration_activations WHERE state='claimed' AND claimed_at IS NOT NULL") != 1 ||
		count(t, f, "SELECT count(*) FROM identity_events WHERE kind='migration-activation-claimed'") != 1 ||
		count(t, f, "SELECT count(*) FROM accounts WHERE id='home' AND password LIKE 'scrypt:%'") != 1 {
		t.Fatal("pending claim did not update the existing account")
	}
}

func TestJellyfinFirstSignInRefusesUnreadableSourceReplies(t *testing.T) {
	brotli, err := base64.StdEncoding.DecodeString("G28A4J0HtqO1C6dQcJt/ItQiZXJ7O6kqTEzqsPQV2RxswIFDYOmiiw6Mg0NutxMlLe7m3DggIxuXEqo5T0NkltE=")
	if err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"brotli", "short"} {
		t.Run(mode, func(t *testing.T) {
			source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				checkServiceEncodings(t, r)
				if r.URL.Path != "/Users/AuthenticateByName" {
					t.Errorf("unexpected source request %s", r.URL.Path)
				}
				if mode == "brotli" {
					w.Header().Set("Content-Encoding", "br")
					w.Write(brotli)
				} else {
					w.Header().Set("Content-Length", "200")
					io.WriteString(w, `{"User":`)
				}
			}))
			defer source.Close()
			f := newFixtureWith(t, nodeenv.Options{Standalone: true, JellyfinURL: source.URL})
			sourceLoginSchema(t, f)
			status, body := f.send("POST", "/api/auth/login", "", `{"username":"Viewer","password":"fixture"}`)
			if status != 502 || !strings.Contains(body, sourceLoginUnavailable) {
				t.Fatalf("sign-in answered %d %s", status, body)
			}
			var accounts int
			if err := f.raw.QueryRow("SELECT COUNT(*) FROM accounts WHERE username='viewer'").Scan(&accounts); err != nil || accounts != 0 {
				t.Fatalf("unexpected account count %d, %v", accounts, err)
			}
		})
	}
}
