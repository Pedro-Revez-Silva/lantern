package routes

import (
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"

	"golang.org/x/crypto/scrypt"

	"lantern/internal/api"
	"lantern/internal/identityprovider"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
)

type selectionRecorder struct {
	mu      sync.Mutex
	changes []api.SelectionChange
}

func recordSelections(kernel *api.Kernel) *selectionRecorder {
	recorder := &selectionRecorder{}
	kernel.OnSelectionChange(func(change api.SelectionChange) {
		recorder.mu.Lock()
		defer recorder.mu.Unlock()
		recorder.changes = append(recorder.changes, change)
	})
	return recorder
}

func (r *selectionRecorder) seen() []api.SelectionChange {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]api.SelectionChange(nil), r.changes...)
}

func TestSignInNotifiesSelectionListenersForTheNewDevice(t *testing.T) {
	f := newFixture(t)
	withPassword(t, f)
	recorder := recordSelections(f.kernel)
	status, body := f.send("POST", "/api/auth/login", "", `{"username":"owner","password":"correct horse battery"}`)
	if status != http.StatusOK {
		t.Fatalf("sign-in: %d %s", status, body)
	}
	seen := recorder.seen()
	if len(seen) != 1 || len(seen[0].Device) != 64 || seen[0].Profile != "" || seen[0].Account != "" {
		t.Fatalf("sign-in notified %+v", seen)
	}
}

func TestApprovingATVConnectionNotifiesSelectionListenersForTheTV(t *testing.T) {
	f := newFixture(t)
	withPassword(t, f)
	storetest.Exec(t, f.raw, "INSERT INTO tv_pairing VALUES ('pairing-hash', 'ABCDEFGH', 'Den TV', ?, NULL)", now+600000)
	recorder := recordSelections(f.kernel)
	status, body := f.send("POST", "/api/tv-pairing/approve", ownerToken, `{"code":"ABCDEFGH","password":"correct horse battery"}`)
	if status != http.StatusOK {
		t.Fatalf("approval: %d %s", status, body)
	}
	seen := recorder.seen()
	if len(seen) != 1 || seen[0] != (api.SelectionChange{Device: "pairing-hash"}) {
		t.Fatalf("approval notified %+v", seen)
	}
}

func TestClearingTheProfileNotifiesSelectionListenersForThatDevice(t *testing.T) {
	f := newFixture(t)
	recorder := recordSelections(f.kernel)
	status, body := f.send("POST", "/api/profiles/clear", ownerToken, `{}`)
	if status != http.StatusOK {
		t.Fatalf("clear: %d %s", status, body)
	}
	seen := recorder.seen()
	if len(seen) != 1 || seen[0] != (api.SelectionChange{Device: api.Digest(ownerToken)}) {
		t.Fatalf("clear notified %+v", seen)
	}
}

func TestChangingAHouseholdPolicyNotifiesSelectionListenersForThatHousehold(t *testing.T) {
	guests := "0123456789abcdef0123456789abcdef"
	f := newFixture(t)
	withPassword(t, f)
	storetest.Exec(t, f.raw, "INSERT INTO accounts (id, username, name, password) VALUES (?, 'guests', 'Guests', 'scrypt:x:y')", guests)
	storetest.Exec(t, f.raw, "INSERT INTO profiles (id, account_id, name, avatar, is_manager) VALUES ('guest', ?, 'Guests', 'amber', 1)", guests)
	recorder := recordSelections(f.kernel)
	status, body := f.send("POST", "/api/manage/accounts/"+guests, ownerToken,
		`{"name":"Guests","canRequest":true,"ageLimit":12,"isAdmin":false,"disabled":false,"requestLimit":20,"requiresApproval":false,"password":"correct horse battery"}`)
	if status != http.StatusOK {
		t.Fatalf("edit: %d %s", status, body)
	}
	seen := recorder.seen()
	if len(seen) != 1 || seen[0] != (api.SelectionChange{Account: guests}) {
		t.Fatalf("policy change notified %+v", seen)
	}
}

func TestJellyfinSignInNotifiesSelectionListenersForTheIssuedDevice(t *testing.T) {
	f := newCompatFixture(t)
	env := nodeenv.Load(func(name string) (string, bool) {
		switch name {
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
	recorder := recordSelections(f.kernel)
	if rec := f.send(http.MethodPost, "/Users/AuthenticateByName", "", string(body)); rec.Code != http.StatusOK {
		t.Fatalf("local sign-in returned %d %s", rec.Code, rec.Body)
	}
	seen := recorder.seen()
	if len(seen) != 1 || len(seen[0].Device) != 64 || seen[0].Profile != "" || seen[0].Account != "" {
		t.Fatalf("Jellyfin sign-in notified %+v", seen)
	}
}

func TestSettingALocalPasswordAfterSingleSignOnNotifiesSelectionListeners(t *testing.T) {
	values := map[string]string{
		"LANTERN_OIDC":              "on",
		"LANTERN_OIDC_ISSUER":       "http://127.0.0.1:48031",
		"LANTERN_OIDC_CLIENT_ID":    "fixture",
		"LANTERN_OIDC_REDIRECT_URI": "http://127.0.0.1:48030" + identityprovider.CallbackPath,
	}
	env := nodeenv.Options{NativeSingleSignOn: true, SingleSignOn: identityprovider.Load(func(key string) (string, bool) {
		value, ok := values[key]
		return value, ok
	})}
	if env.SingleSignOn.Config == nil {
		t.Fatal(env.SingleSignOn.Problem)
	}
	f := newFixtureWith(t, env)
	migration, err := os.ReadFile("../store/migrations/004-first-use.sql")
	if err != nil {
		t.Fatal(err)
	}
	schemaStart := strings.Index(string(migration), "CREATE TABLE IF NOT EXISTS identity_provider_links")
	schemaEnd := strings.Index(string(migration), "CREATE TABLE IF NOT EXISTS account_setup_invitations")
	if schemaStart < 0 || schemaEnd <= schemaStart {
		t.Fatal("OIDC table definitions missing")
	}
	setupExec(t, f, string(migration[schemaStart:schemaEnd]))
	storetest.Exec(t, f.raw, "UPDATE accounts SET password='identity-provider:no-local-password:abc' WHERE id='home'")
	storetest.Exec(t, f.raw, `INSERT INTO identity_provider_proofs (device_token,account_id,profile_id,issuer,subject,verified_at,expires_at)
		VALUES (?,?,?,?,?,?,?)`, api.Digest(ownerToken), "home", "owner", values["LANTERN_OIDC_ISSUER"], "subject", now, now+600000)
	router, disabled, err := api.NewRouter(t.Context(), f.kernel, newOIDCRoutes(f.env).routes(), api.Selection{Groups: []string{OIDCGroup}})
	if err != nil || len(disabled) != 0 {
		t.Fatalf("OIDC router: %v %v", err, disabled)
	}
	recorder := recordSelections(f.kernel)
	request := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "http://lantern.test/api/auth/oidc/password", strings.NewReader(`{"password":"a long replacement secret"}`))
	request.Header.Set("Cookie", "lantern_device="+ownerToken)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-Lantern-Request", "1")
	handler, claimed := router.Claim(request)
	if !claimed {
		t.Fatal("set password was not claimed")
	}
	reply := httptest.NewRecorder()
	handler.ServeHTTP(reply, request)
	if reply.Code != http.StatusOK {
		t.Fatalf("set password: %d %s", reply.Code, reply.Body)
	}
	seen := recorder.seen()
	if len(seen) != 1 || len(seen[0].Device) != 64 || seen[0].Device == api.Digest(ownerToken) {
		t.Fatalf("setting a local password notified %+v", seen)
	}
}
