package routes

import (
	"strings"
	"testing"

	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
)

const incorrect = `{"error":"The username or password is incorrect."}`

func TestRefusedSignInsCostOneVerificationLikeAWrongPassword(t *testing.T) {
	f := newFixture(t)
	storetest.Exec(t, f.raw, "UPDATE accounts SET password=? WHERE id='home'", nodeHash(t, "correct horse battery"))
	storetest.Exec(t, f.raw, "INSERT INTO accounts (id, username, name, password, disabled) VALUES ('off', 'disabled', 'Off', ?, 1)", nodeHash(t, "correct horse battery"))
	storetest.Exec(t, f.raw, "INSERT INTO accounts (id, username, name, password) VALUES ('sso', 'linked', 'Linked', 'identity-provider:no-local-password:abc')")
	storetest.Exec(t, f.raw, "INSERT INTO accounts (id, username, name, password) VALUES ('demo-household', 'demo', 'Demo', ?)", nodeHash(t, "correct horse battery"))
	for _, c := range []struct{ name, body string }{
		{"wrong password", `{"username":"owner","password":"wrong"}`},
		{"unknown username", `{"username":"nobody","password":"correct horse battery"}`},
		{"disabled household", `{"username":"disabled","password":"correct horse battery"}`},
		{"no local password", `{"username":"linked","password":"correct horse battery"}`},
		{"demo household while the demo is off", `{"username":"demo","password":"correct horse battery"}`},
	} {
		before := f.kernel.Derivations()
		status, body := f.send("POST", "/api/auth/login", "", c.body)
		expect(t, status, body, 401, incorrect)
		if derived := f.kernel.Derivations() - before; derived != 1 {
			t.Errorf("%s: %d key derivations, want exactly 1", c.name, derived)
		}
	}
}

func TestSignInRechecksThePasswordInsideItsTransaction(t *testing.T) {
	f := newFixture(t)
	password, other := nodeHash(t, "correct horse battery"), nodeHash(t, "2468")
	storetest.Exec(t, f.raw, "UPDATE accounts SET password=? WHERE id='home'", password)
	before := count(t, f, "SELECT COUNT(*) FROM devices")
	got := changedAfterTheVerification(t, f, []string{"UPDATE accounts SET password='" + other + "' WHERE id='home'"}, "POST", "/api/auth/login", `{"username":" OWNER ","password":"correct horse battery"}`)
	expect(t, got.status, got.body, 401, `{"error":"Household access changed. Sign in again."}`)
	if after := count(t, f, "SELECT COUNT(*) FROM devices"); after != before || count(t, f, "SELECT COUNT(*) FROM identity_events WHERE kind='signed-in'") != 0 {
		t.Fatal("a session was issued after the password changed")
	}
}

func TestStandaloneSignInUsesLocalPasswordsWhileImportedActivationIsPending(t *testing.T) {
	f := newFixtureWith(t, nodeenv.Options{AllowSignup: true, Standalone: true, JellyfinMigration: true})
	password := nodeHash(t, "correct horse battery")
	storetest.Exec(t, f.raw, "UPDATE accounts SET password=? WHERE id='home'", password)
	storetest.Exec(t, f.raw, "CREATE TABLE jellyfin_migration_activations (account_id TEXT PRIMARY KEY, state TEXT NOT NULL)")
	storetest.Exec(t, f.raw, "INSERT INTO jellyfin_migration_activations VALUES ('linked','pending')")
	status, body := f.send("POST", "/api/auth/login", "", `{"username":"owner","password":"correct horse battery"}`)
	if status != 200 {
		t.Fatalf("local sign-in returned %d: %s", status, body)
	}
	for _, username := range []string{"owner", "linked", "missing"} {
		status, body := f.send("POST", "/api/auth/login", "", `{"username":"`+username+`","password":"wrong"}`)
		expect(t, status, body, 401, `{"error":"`+messageLegacyPassword+`"}`)
	}
}

func TestRegistrationRechecksTheUsernameInsideItsTransaction(t *testing.T) {
	f := newFixtureWith(t, nodeenv.Options{AllowSignup: true})
	got := changedBeforeTheWrite(t, f, []string{"INSERT INTO accounts (id, username, name, password) VALUES ('rival', 'newcomer', 'Rival', 'scrypt:x:y')"}, "POST", "/api/auth/register", `{"username":"Newcomer","password":"long enough secret","name":"New Home"}`)
	expect(t, got.status, got.body, 409, `{"error":"That username already exists."}`)
	if n := count(t, f, "SELECT COUNT(*) FROM profiles WHERE name='New Home'"); n != 0 {
		t.Fatalf("%d profiles were created for a taken username", n)
	}
}

func TestAPendingMigrationActivationHandsSignInToNode(t *testing.T) {
	f := newFixtureWith(t, nodeenv.Options{AllowSignup: true})
	if status, _ := f.send("POST", "/api/auth/login", "", `{"username":"owner","password":"x"}`); status != 401 {
		t.Fatalf("sign-in was not native before the activation: %d", status)
	}
	storetest.Exec(t, f.raw, "CREATE TABLE jellyfin_migration_activations (account_id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, server_id TEXT NOT NULL, source_user_id TEXT NOT NULL, source_name TEXT NOT NULL, state TEXT NOT NULL, sentinel TEXT NOT NULL, migration_id TEXT NOT NULL, created_at INTEGER NOT NULL, claimed_at INTEGER)")
	storetest.Exec(t, f.raw, "INSERT INTO jellyfin_migration_activations VALUES ('home', 'owner', 's', 'u', 'Owner', 'pending', 'jellyfin-migration-pending:x', 'm', 1, NULL)")
	for _, tc := range []struct {
		path, body string
		remaining  int
	}{
		{"login", `{"username":"owner","password":"x"}`, 9},
		{"register", `{"username":"owner","password":"long enough secret","name":"Home"}`, 10},
	} {
		path := "/api/auth/" + tc.path
		for range tc.remaining {
			if status, _ := f.send("POST", path, "", tc.body); status != 418 {
				t.Fatalf("%s stayed native while an activation was pending: %d", path, status)
			}
		}
		if status, body := f.send("POST", path, "", tc.body); status != 429 || !strings.Contains(body, "Too many attempts") {
			t.Errorf("%s lost its allowance during hand-off: %d %s", path, status, body)
		}
	}
	storetest.Exec(t, f.raw, "UPDATE jellyfin_migration_activations SET state='claimed'")
	if status, _ := f.send("POST", "/api/auth/login", "", `{"username":"owner","password":"x"}`); status != 429 {
		t.Errorf("the native sign-in window reset when the activation was claimed: %d", status)
	}
	if status, _ := f.send("POST", "/api/auth/login", "", `{"username":"unrelated","password":"x"}`); status != 401 {
		t.Fatalf("sign-in did not return once the activation was claimed: %d", status)
	}
}

func TestUsernamesWithCharactersGoCannotNormaliseGoToNode(t *testing.T) {
	f := newFixtureWith(t, nodeenv.Options{AllowSignup: true})
	if status, _ := f.send("POST", "/api/auth/login", "", "{\"username\":\"\U00016D67\U00016D67\",\"password\":\"x\"}"); status != 418 {
		t.Fatalf("a Kirat Rai username was signed in natively: %d", status)
	}
	if status, _ := f.send("POST", "/api/auth/login", "", "{\"username\":\"\U0001CCD6dmin\",\"password\":\"x\"}"); status != 401 {
		t.Fatalf("an outlined capital was not normalised natively: %d", status)
	}
	for range 10 {
		if status, _ := f.send("POST", "/api/auth/register", "", "{\"username\":\"\U00016D67\U00016D67x\",\"password\":\"long enough secret\",\"name\":\"N\"}"); status != 418 {
			t.Fatalf("a deferred registration was answered natively: %d", status)
		}
	}
	status, body := f.send("POST", "/api/auth/register", "", `{"username":"plain","password":"long enough secret","name":"N"}`)
	expect(t, status, body, 429, `{"error":"Too many attempts. Please try again in a minute."}`)
}

func TestEveryLoneSurrogateSpellingOfOneUsernameSharesOneAllowance(t *testing.T) {
	f := newFixture(t)
	storetest.Exec(t, f.raw, "INSERT INTO accounts (id, username, name, password) VALUES ('spelled', 'throttle�key', 'Spelled', ?)", nodeHash(t, "correct horse battery"))
	for range 10 {
		status, body := f.send("POST", "/api/auth/login", "", `{"username":"throttle�key","password":"wrong"}`)
		expect(t, status, body, 401, incorrect)
	}
	for _, spelling := range []string{`throttle\ud800key`, `throttle\udbffkey`, `throttle\udc00key`, `Throttle\ud801KEY`, ` throttle�key `} {
		for _, password := range []string{"wrong", "correct horse battery"} {
			status, body := f.send("POST", "/api/auth/login", "", `{"username":"`+spelling+`","password":"`+password+`"}`)
			expect(t, status, body, 429, `{"error":"Too many attempts. Please try again in a minute."}`)
		}
	}
}
