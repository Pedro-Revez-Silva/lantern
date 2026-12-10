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
	cfg := backgroundTVConfig(t, "sign-in")
	cfg.NativeRoutes = config.NativeRoutes{Groups: []string{"sign-in"}}
	t.Setenv("LANTERN_ALLOW_SIGNUP", "false")
	t.Setenv("LANTERN_JELLYFIN_COMPAT", "false")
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
	native, closeNative, err := nativeRoutes(t.Context(), cfg, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	defer closeNative()
	request := httptest.NewRequest(http.MethodPost, "/api/auth/login", strings.NewReader(fmt.Sprintf(`{"username":"owner","password":%q}`, password)))
	request.Header.Set("X-Lantern-Request", "1")
	request.Header.Set("Content-Type", "application/json")
	handler, ok := native.Claim(request)
	if !ok {
		t.Fatal("native login was unavailable")
	}
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("native login returned %d", response.Code)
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
