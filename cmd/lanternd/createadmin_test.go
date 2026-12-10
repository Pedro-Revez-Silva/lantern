package main

import (
	"bytes"
	"crypto/rand"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lantern/internal/config"
	"lantern/internal/store/storetest"
)

func createAdminWith(t *testing.T, database, input string, args ...string) (string, error) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "stdin")
	if err := os.WriteFile(path, []byte(input), 0o600); err != nil {
		t.Fatal(err)
	}
	in, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer in.Close()
	var out bytes.Buffer
	err = createAdmin(t.Context(), args, database, in, &out)
	return out.String(), err
}

func twice(password string) string { return password + "\n" + password + "\n" }

func TestCreateAdminBootstrapsTheFirstHouseholdWithoutSignup(t *testing.T) {
	cfg := signInConfig(t)
	raw := storetest.Raw(t, cfg.Database)
	password := rand.Text()
	out, err := createAdminWith(t, cfg.Database, twice(password), "--username", " ＯＷＮＥＲ ", "--name", "The household")
	if err != nil || !strings.Contains(out, "Administrator created.") || strings.Contains(out, password) {
		t.Fatalf("output %q, %v", out, err)
	}
	var account string
	if err := raw.QueryRow(`SELECT a.username||'|'||a.name||'|'||a.is_admin||'|'||(a.external_id IS NULL)||'|'||p.name||'|'||p.is_manager||'|'||(p.age_limit IS NULL)
		FROM accounts a JOIN profiles p ON p.account_id=a.id WHERE a.id<>'demo-household'`).Scan(&account); err != nil || account != "owner|The household|1|1|The household|1|1" {
		t.Fatalf("account %q, %v", account, err)
	}
	var stored string
	if err := raw.QueryRow("SELECT password FROM accounts WHERE username='owner'").Scan(&stored); err != nil || stored == "" || strings.Contains(stored, password) {
		t.Fatalf("the stored password is missing or not hashed: %v", err)
	}
	if status := signInStatus(t, cfg, "owner", password); status != http.StatusOK {
		t.Fatalf("native login returned %d", status)
	}
}

func signInConfig(t *testing.T) config.Config {
	t.Helper()
	cfg := backgroundTVConfig(t, "sign-in")
	cfg.NativeRoutes = config.NativeRoutes{Groups: []string{"sign-in"}}
	t.Setenv("LANTERN_ALLOW_SIGNUP", "false")
	t.Setenv("LANTERN_JELLYFIN_COMPAT", "false")
	return cfg
}

func signInStatus(t *testing.T, cfg config.Config, username, password string) int {
	t.Helper()
	native, closeNative, err := nativeRoutes(t.Context(), cfg, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	defer closeNative()
	request := httptest.NewRequest(http.MethodPost, "/api/auth/login", strings.NewReader(fmt.Sprintf(`{"username":%q,"password":%q}`, username, password)))
	request.Header.Set("X-Lantern-Request", "1")
	request.Header.Set("Content-Type", "application/json")
	handler, ok := native.Claim(request)
	if !ok {
		t.Fatal("native login was unavailable")
	}
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	return response.Code
}

func TestCreateAdminAcceptsExactlyTheUsernamesThatCanSignIn(t *testing.T) {
	const decomposed, astral, ligature = "e\u0301", "\U0001F525", "\uFB03"
	for _, c := range []struct {
		name, username string
		signIn         int
	}{
		{"100 decomposed characters", strings.Repeat(decomposed, 50), http.StatusOK},
		{"102 decomposed characters that normalize to 51", strings.Repeat(decomposed, 51), http.StatusBadRequest},
		{"101 characters", strings.Repeat("a", 101), http.StatusBadRequest},
		{"100 characters outside the basic plane", strings.Repeat(astral, 100), http.StatusOK},
		{"101 characters outside the basic plane", strings.Repeat(astral, 101), http.StatusBadRequest},
		{"100 characters inside spaces", " " + strings.Repeat("a", 100) + " ", http.StatusOK},
		{"34 ligatures that normalize to 102 characters", strings.Repeat(ligature, 34), http.StatusOK},
		{"one ligature that normalizes to 3 characters", ligature, http.StatusOK},
	} {
		t.Run(c.name, func(t *testing.T) {
			cfg := signInConfig(t)
			password := rand.Text()
			_, err := createAdminWith(t, cfg.Database, twice(password), "--username", c.username, "--name", "Owner")
			if c.signIn == http.StatusOK && err != nil {
				t.Fatal(err)
			}
			if c.signIn != http.StatusOK && (err == nil || !strings.Contains(err.Error(), "between 3 and 100")) {
				t.Fatalf("create-admin accepted a username that cannot sign in: %v", err)
			}
			if status := signInStatus(t, cfg, c.username, password); status != c.signIn {
				t.Fatalf("sign-in returned %d, want %d", status, c.signIn)
			}
		})
	}
}

func TestCreateAdminRefusesWithoutChangingAccounts(t *testing.T) {
	const native = "INSERT INTO accounts (id,username,name,password) VALUES ('house','owner','Owner','')"
	const external = "INSERT INTO accounts (id,username,name,password,external_id) VALUES ('house','owner','Owner','','fixture')"
	password := rand.Text()
	valid := []string{"--username", "owner"}
	for _, c := range []struct {
		name, seed, input, want string
		args                    []string
	}{
		{"an existing native household", native, twice(password), "A native household already exists.", []string{"--username", "other"}},
		{"a taken username", external, twice(password), "That username already exists.", valid},
		{"no username", "", twice(password), adminUsage, nil},
		{"an unknown option", "", twice(password), adminUsage, []string{"--username", "owner", "--password", "x"}},
		{"a trailing argument", "", twice(password), adminUsage, []string{"--username", "owner", "extra"}},
		{"a short username", "", twice(password), "between 3 and 100", []string{"--username", " ab "}},
		{"a long name", "", twice(password), "between 1 and 60", []string{"--username", "owner", "--name", strings.Repeat("n", 61)}},
		{"a short password", "", twice("seven77"), "between 8 and 256", valid},
		{"different passwords", "", password + "\n" + rand.Text() + "\n", "Passwords do not match.", valid},
		{"one password", "", password + "\n", "Two password lines are required", valid},
	} {
		t.Run(c.name, func(t *testing.T) {
			database := storetest.NewDatabase(t)
			raw := storetest.Raw(t, database)
			count := func() (accounts int) {
				if err := raw.QueryRow("SELECT (SELECT count(*) FROM accounts)+(SELECT count(*) FROM profiles)").Scan(&accounts); err != nil {
					t.Fatal(err)
				}
				return accounts
			}
			if c.seed != "" {
				storetest.Exec(t, raw, c.seed)
			}
			before := count()
			out, err := createAdminWith(t, database, c.input, c.args...)
			if err == nil || !strings.Contains(err.Error(), c.want) || out != "" {
				t.Fatalf("output %q, error %v, want %q", out, err, c.want)
			}
			if after := count(); after != before {
				t.Fatalf("accounts and profiles went from %d to %d", before, after)
			}
		})
	}
	if _, err := createAdminWith(t, filepath.Join(t.TempDir(), "absent.sqlite"), twice(password), valid...); err == nil || !strings.Contains(err.Error(), "does not exist") {
		t.Fatalf("missing database: %v", err)
	}
}

func TestCreateAdminRecordsTheAdministratorOrNothing(t *testing.T) {
	for _, c := range []struct{ name, seed, want string }{
		{"a working database", "", "1|1|1"},
		{"a profile that cannot be saved", "CREATE TRIGGER no_profile BEFORE INSERT ON profiles BEGIN SELECT RAISE(ABORT,'injected failure'); END", "0|0|0"},
	} {
		t.Run(c.name, func(t *testing.T) {
			database := storetest.NewDatabase(t)
			raw := storetest.Raw(t, database)
			storetest.Exec(t, raw, "DELETE FROM accounts WHERE id='demo-household'")
			if c.seed != "" {
				storetest.Exec(t, raw, c.seed)
			}
			_, err := createAdminWith(t, database, twice(rand.Text()), "--username", "owner")
			if failed := err != nil; failed != (c.seed != "") {
				t.Fatal(err)
			}
			var counts string
			if err := raw.QueryRow(`SELECT (SELECT count(*) FROM accounts)||'|'||(SELECT count(*) FROM profiles)||'|'||
				(SELECT count(*) FROM identity_events WHERE kind='operator-admin-created')`).Scan(&counts); err != nil || counts != c.want {
				t.Fatalf("accounts|profiles|events %q, %v, want %q", counts, err, c.want)
			}
		})
	}
}

func TestCreateAdminLimitsNamesAndPasswords(t *testing.T) {
	const name, password = "between 1 and 60", "between 8 and 256"
	for _, c := range []struct {
		name, password, want string
	}{
		{"O", strings.Repeat("p", 8), ""},
		{strings.Repeat("n", 60), strings.Repeat("p", 256), ""},
		{" ", strings.Repeat("p", 8), name},
		{strings.Repeat("n", 61), strings.Repeat("p", 8), name},
		{"Owner", strings.Repeat("p", 7), password},
		{"Owner", strings.Repeat("p", 257), password},
	} {
		_, err := createAdminWith(t, storetest.NewDatabase(t), twice(c.password), "--username", "owner", "--name", c.name)
		if c.want == "" && err != nil {
			t.Errorf("name of %d, password of %d: %v", len(c.name), len(c.password), err)
		}
		if c.want != "" && (err == nil || !strings.Contains(err.Error(), c.want)) {
			t.Errorf("name of %d, password of %d: %v, want %q", len(c.name), len(c.password), err, c.want)
		}
	}
}

func TestCreateAdminRefusesAnUninterpretableUsername(t *testing.T) {
	_, err := createAdminWith(t, storetest.NewDatabase(t), twice(rand.Text()), "--username", "owner\U00016D67", "--name", "Owner")
	if err == nil || !strings.Contains(err.Error(), "cannot interpret") {
		t.Fatal(err)
	}
}

func TestCreateAdminIsAnOperatorCommand(t *testing.T) {
	var out, problems bytes.Buffer
	code, handled := commandLine([]string{"create-admin"}, &out, &problems)
	if !handled || code != 1 || out.Len() != 0 || problems.String() != adminUsage+"\n" {
		t.Fatalf("exit %d, handled %v, stdout %q, stderr %q", code, handled, out.String(), problems.String())
	}
}

func TestCreateAdminKeepsMigratedHouseholds(t *testing.T) {
	database := storetest.NewDatabase(t)
	raw := storetest.Raw(t, database)
	storetest.Exec(t, raw, "INSERT INTO accounts (id,username,name,password,external_id) VALUES ('house','migrated','Migrated','','fixture')")
	if _, err := createAdminWith(t, database, twice(rand.Text()), "--username", "owner"); err != nil {
		t.Fatal(err)
	}
	var admins string
	if err := raw.QueryRow("SELECT group_concat(username||':'||is_admin) FROM (SELECT * FROM accounts WHERE id<>'demo-household' ORDER BY username)").Scan(&admins); err != nil || admins != "migrated:0,owner:1" {
		t.Fatalf("accounts %q, %v", admins, err)
	}
}
