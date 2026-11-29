package routes

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/nodeenv"
)

const setupAccount = "0123456789abcdef0123456789abcdef"

func setupFixture(t *testing.T, source string, clock func() time.Time) *fixture {
	t.Helper()
	f := newFixtureWithClock(t, nodeenv.Options{AllowSignup: true}, clock)
	withPassword(t, f)
	for _, query := range []string{
		"UPDATE accounts SET age_limit=NULL WHERE id='home'",
		"CREATE TABLE external_identities (source TEXT,server_id TEXT,kind TEXT,external_id TEXT,native_id TEXT)",
		"CREATE TABLE jellyfin_migrations (id TEXT)",
		"CREATE TABLE jellyfin_migration_activations (account_id TEXT,profile_id TEXT,server_id TEXT,source_user_id TEXT,state TEXT,sentinel TEXT)",
		"CREATE TABLE seerr_migration_activations (account_id TEXT,profile_id TEXT,instance_id TEXT,source_user_id TEXT,sentinel TEXT)",
		`CREATE TABLE account_setup_invitations (
			account_id TEXT PRIMARY KEY REFERENCES accounts(id), token_hash TEXT NOT NULL UNIQUE, server_id TEXT NOT NULL,
			source_user_id TEXT NOT NULL, credential_hash TEXT NOT NULL, events_before INTEGER NOT NULL,
			created_by TEXT NOT NULL REFERENCES profiles(id), created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`,
		"INSERT INTO accounts (id,username,name,password) VALUES ('" + setupAccount + "','new-household','New household','seerr-migration-pending:fixture')",
		"INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES ('new-owner','" + setupAccount + "','New owner','violet',1)",
		"INSERT INTO device_accounts (device_token,account_id) VALUES ('" + api.Digest(memberToken) + "','" + setupAccount + "')",
		"INSERT INTO account_sessions (id,device_token,account_id,created_at,last_seen_at,expires_at) VALUES ('new-grant','" + api.Digest(memberToken) + "','" + setupAccount + "',0,0,1795003600000)",
		"INSERT INTO external_identities VALUES ('" + source + "','source-server','user','source-user','new-owner')",
	} {
		setupExec(t, f, query)
	}
	if source == "jellyfin" {
		setupExec(t, f, "INSERT INTO jellyfin_migration_activations VALUES ('"+setupAccount+"','new-owner','source-server','source-user','needs-password','seerr-migration-pending:fixture')")
	} else {
		setupExec(t, f, "INSERT INTO seerr_migration_activations VALUES ('"+setupAccount+"','new-owner','source-server','source-user','seerr-migration-pending:fixture')")
	}
	router, _, err := api.NewRouter(t.Context(), f.kernel, All(f.env), api.Selection{Groups: []string{accountSetupGroup, "sign-in"}})
	if err != nil {
		t.Fatal(err)
	}
	f.server.Close()
	f.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handler, ok := router.Claim(r)
		if !ok {
			w.WriteHeader(http.StatusTeapot)
			return
		}
		handler.ServeHTTP(w, r)
	}))
	t.Cleanup(f.server.Close)
	return f
}

const setupManagementPath = "/api/manage/account-setup/" + setupAccount + "/invitation"
const setupAdministratorProof = `{"password":"correct horse battery"}`
const setupFixturePassword = "test setup passphrase"

func issueSetup(t *testing.T, f *fixture) accountSetupIssued {
	t.Helper()
	status, body := f.send("POST", setupManagementPath, ownerToken, setupAdministratorProof)
	var invitation accountSetupIssued
	err := json.Unmarshal([]byte(body), &invitation)
	if status != 201 || err != nil || len(invitation.Token) != 64 || invitation.AccountID != setupAccount {
		t.Fatalf("issue setup link: status %d, decode error %v", status, err)
	}
	return invitation
}

func claimSetup(f *fixture, token string) (int, string) {
	return f.send("POST", "/api/auth/setup", "", `{"token":"`+token+`","password":"`+setupFixturePassword+`"}`)
}

func TestAccountSetupCompletesOnceAndDetachesExistingGrants(t *testing.T) {
	for _, source := range []string{"jellyfin", "seerr"} {
		t.Run(source, func(t *testing.T) {
			f := setupFixture(t, source, func() time.Time { return time.UnixMilli(now) })
			first := issueSetup(t, f)
			invitation := issueSetup(t, f)
			if invitation.ExpiresAt != now+setupLifetime || invitation.Token == first.Token {
				t.Fatal("reissue must create a new link with a 24-hour expiry")
			}
			if count(t, f, "SELECT count(*) FROM account_setup_invitations WHERE length(token_hash)=64 AND token_hash<>''") != 1 {
				t.Fatal("the database does not have exactly one token digest")
			}
			status, body := claimSetup(f, first.Token)
			expect(t, status, body, 404, `{"error":"`+setupExpired+`"}`)
			var group sync.WaitGroup
			statuses := make(chan int, 2)
			for range 2 {
				group.Go(func() {
					status, _ := claimSetup(f, invitation.Token)
					statuses <- status
				})
			}
			group.Wait()
			a, b := <-statuses, <-statuses
			if !(a == 200 && b == 404 || a == 404 && b == 200) {
				t.Fatalf("concurrent claims returned %d and %d", a, b)
			}
			if count(t, f, "SELECT count(*) FROM device_accounts WHERE account_id='"+setupAccount+"'") != 0 ||
				count(t, f, "SELECT count(*) FROM account_setup_invitations") != 0 ||
				count(t, f, "SELECT count(*) FROM identity_events WHERE kind='account-setup-completed' AND actor_id IS NULL") != 1 {
				t.Fatal("link consumption, grant revocation and audit did not commit together")
			}
			status, body = f.send("POST", "/api/auth/login", "", `{"username":"new-household","password":"`+setupFixturePassword+`"}`)
			if source == "seerr" && status != 200 {
				t.Fatalf("native password login returned %d %s", status, body)
			}
		})
	}
}

func TestAccountSetupRequiresLiveBindingIssuerAndInvitation(t *testing.T) {
	for _, tc := range []struct {
		name, change string
		after        int64
	}{
		{"exact expiry", "", setupLifetime},
		{"issuer loses authority", "UPDATE profiles SET is_manager=0 WHERE id='owner'", 0},
		{"binding removed", "DELETE FROM external_identities", 0},
		{"household disabled and reenabled", "INSERT INTO identity_events VALUES ('disable','" + setupAccount + "','owner','account-updated',NULL,'{\"disabled\":true}',1795000000001)", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var clock atomic.Int64
			clock.Store(now)
			f := setupFixture(t, "jellyfin", func() time.Time { return time.UnixMilli(clock.Load()) })
			invitation := issueSetup(t, f)
			if tc.change != "" {
				setupExec(t, f, tc.change)
			}
			clock.Add(tc.after)
			status, body := claimSetup(f, invitation.Token)
			expect(t, status, body, 404, `{"error":"`+setupExpired+`"}`)
			if count(t, f, "SELECT count(*) FROM account_setup_invitations") != 1 {
				t.Fatal("refusal consumed the link")
			}
		})
	}
}

func TestAccountSetupAdmissionCancellationAndLimits(t *testing.T) {
	f := setupFixture(t, "seerr", func() time.Time { return time.UnixMilli(now) })
	status, body := f.send("POST", setupManagementPath, memberToken, setupAdministratorProof)
	expect(t, status, body, 403, `{"error":"`+setupAdminOnly+`"}`)
	status, body = f.send("POST", setupManagementPath, ownerToken, `{"password":"wrong"}`)
	expect(t, status, body, 403, `{"error":"`+messagePasswordIncorrect+`"}`)
	status, body = f.send("GET", setupManagementPath, ownerToken, "")
	expect(t, status, body, 405, `{"error":"Use POST."}`)
	status, body = f.send("OPTIONS", "/api/auth/setup", "", "")
	expect(t, status, body, 204, "")
	invitation := issueSetup(t, f)
	status, body = f.send("POST", setupManagementPath+"/cancel", ownerToken, setupAdministratorProof)
	expect(t, status, body, 200, `{"accountId":"`+setupAccount+`"}`)
	status, body = f.send("POST", setupManagementPath+"/cancel", ownerToken, setupAdministratorProof)
	expect(t, status, body, 404, `{"error":"`+setupNoInvitation+`"}`)
	for range 5 {
		status, body := claimSetup(f, invitation.Token)
		expect(t, status, body, 404, `{"error":"`+setupExpired+`"}`)
	}
	status, body = claimSetup(f, invitation.Token)
	expect(t, status, body, 429, `{"error":"`+api.MessageTooManyAttempts+`"}`)
	for range 54 {
		status, body := f.send("POST", "/api/auth/setup", "", "{}")
		expect(t, status, body, 400, `{"error":"`+api.MessageInvalidFields+`"}`)
	}
	status, body = claimSetup(f, strings.Repeat("a", 64))
	expect(t, status, body, 429, `{"error":"`+api.MessageTooManyAttempts+`"}`)
}

func TestAccountSetupClaimsOnlySelectedRoutesAndWaitsForNodeSchema(t *testing.T) {
	f := setupFixture(t, "seerr", func() time.Time { return time.UnixMilli(now) })
	for _, route := range accountSetupRoutes() {
		if route.Group != accountSetupGroup {
			t.Fatalf("route registered under %q", route.Group)
		}
	}
	router, _, err := api.NewRouter(t.Context(), f.kernel, accountSetupRoutes(), api.Selection{All: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, claimed := router.Claim(httptest.NewRequest("POST", "/api/auth/setup", nil)); claimed {
		t.Fatal("all would select the account setup group")
	}
	setupExec(t, f, "DROP TABLE account_setup_invitations")
	status, body := claimSetup(f, strings.Repeat("a", 64))
	expect(t, status, body, 404, `{"error":"`+setupExpired+`"}`)
	for range 20 {
		status, body := f.send("POST", setupManagementPath, ownerToken, setupAdministratorProof)
		expect(t, status, body, 418, "")
	}
	status, body = f.send("POST", setupManagementPath, ownerToken, setupAdministratorProof)
	expect(t, status, body, 429, `{"error":"`+api.MessageTooManyAttempts+`"}`)
}

func setupExec(t *testing.T, f *fixture, query string) {
	t.Helper()
	if _, err := f.raw.Exec(query); err != nil {
		t.Fatal(err)
	}
}
