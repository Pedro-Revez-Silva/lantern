package routes

import (
	"strings"
	"testing"

	"lantern/internal/api"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
)

func withPassword(t *testing.T, f *fixture) (string, string) {
	t.Helper()
	password, other := nodeHash(t, "correct horse battery"), nodeHash(t, "2468")
	storetest.Exec(t, f.raw, "UPDATE accounts SET password=? WHERE id='home'", password)
	return password, other
}

func TestManagementWritesRecheckTheHouseholdPasswordInsideTheirTransaction(t *testing.T) {
	cases := []struct {
		name, path, body, message string
		unchanged                 string
	}{
		{"create a profile", "/api/profiles/create", `{"accountId":"home","password":"correct horse battery","name":"Newcomer","avatar":"sage","ageLimit":null,"canRequest":false}`, "Household access changed. Try again.", "SELECT COUNT(*) FROM profiles"},
		{"protect a profile", "/api/profiles/protect", `{"profileId":"member","password":"correct horse battery","pin":"1357"}`, "Household access changed. Try again.", "SELECT COUNT(*) FROM profiles WHERE pin IS NOT NULL"},
		{"edit a profile", "/api/profiles/edit", `{"accountId":"home","profileId":"member","password":"correct horse battery","name":"Renamed","avatar":"sage","ageLimit":12,"canRequest":false,"disabled":false}`, "Household access changed. Sign in again.", "SELECT COUNT(*) FROM profiles WHERE name='Renamed'"},
		{"change the password", "/api/household/password", `{"password":"correct horse battery","newPassword":"another long secret"}`, "Household access changed. Sign in again.", "SELECT COUNT(*) FROM devices"},
		{"revoke the other devices", "/api/household/devices", `{"action":"revoke-others","password":"correct horse battery"}`, "Household access changed. Sign in again.", "SELECT COUNT(*) FROM device_accounts"},
		{"create a household", "/api/manage/accounts", `{"name":"Guests","canRequest":true,"ageLimit":null,"isAdmin":false,"disabled":false,"requestLimit":20,"requiresApproval":false,"username":"guests","password":"correct horse battery","newPassword":"guest household secret"}`, "Household access changed. Sign in again.", "SELECT COUNT(*) FROM accounts"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := newFixture(t)
			_, other := withPassword(t, f)
			before := count(t, f, c.unchanged)
			events := count(t, f, "SELECT COUNT(*) FROM identity_events")
			got := changedAfterTheVerification(t, f, []string{"UPDATE accounts SET password='" + other + "' WHERE id='home'"}, "POST", c.path, c.body)
			expect(t, got.status, got.body, 409, `{"error":"`+c.message+`"}`)
			if count(t, f, c.unchanged) != before || count(t, f, "SELECT COUNT(*) FROM identity_events") != events {
				t.Fatal("the write went ahead after the password changed")
			}
		})
	}
}

func TestChangingThePasswordRevokesOtherDevicesAndRotatesThisOne(t *testing.T) {
	f := newFixture(t)
	withPassword(t, f)
	request := strings.NewReader(`{"password":"correct horse battery","newPassword":"another long secret"}`)
	status, body, cookie := f.sendWithCookie("POST", "/api/household/password", ownerToken, request)
	if status != 200 || !strings.Contains(body, `"activeProfile":{"id":"owner"`) {
		t.Fatalf("%d %s", status, body)
	}
	if !strings.HasPrefix(cookie, "lantern_device=") || !strings.HasSuffix(cookie, "; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000") {
		t.Fatalf("cookie %q", cookie)
	}
	raw := strings.TrimSuffix(strings.TrimPrefix(cookie, "lantern_device="), "; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000")
	if n := count(t, f, "SELECT COUNT(*) FROM devices WHERE token='"+api.Digest(ownerToken)+"'"); n != 0 {
		t.Fatal("the old cookie still names a device")
	}
	if n := count(t, f, "SELECT COUNT(*) FROM device_accounts WHERE device_token='"+api.Digest(memberToken)+"'"); n != 0 {
		t.Fatal("the other device kept its household")
	}
	if n := count(t, f, "SELECT COUNT(*) FROM device_accounts WHERE device_token='"+api.Digest(raw)+"' AND account_id='home'"); n != 1 {
		t.Fatal("the new device lost its household")
	}
	if n := count(t, f, "SELECT COUNT(*) FROM identity_events WHERE kind='password-changed' AND actor_id='owner'"); n != 1 {
		t.Fatal("the change was not audited")
	}
}

func TestHouseholdManagementStaysNativeWhileTheJellyfinCompatibleAPIIsOn(t *testing.T) {
	reason := "Node chooses the Jellyfin sign-in profile and re-reads an API key's grant inside their write transactions, and lanternd always ships with that Node, so a Go PIN change or revocation can no longer be lost to them"
	for _, compat := range []nodeenv.Compat{{}, {Defined: true}, {Defined: true, Enabled: "on"}, {Defined: true, Enabled: "true"}, {Defined: true, Enabled: "off"}} {
		for _, route := range All(nodeenv.Options{Compat: compat}) {
			if route.Group == manageFamily.Group && route.Withheld != "" {
				t.Fatalf("%s %s is withheld with %+v (%q); it should stay native: %s", route.Method, route.Path, compat, route.Withheld, reason)
			}
		}
	}
	for _, route := range All(nodeenv.Options{SingleSignOnDefined: true, Compat: nodeenv.Compat{Defined: true, Enabled: "on"}}) {
		if route.Group == manageFamily.Group && route.Withheld != singleSignOnWithheld {
			t.Fatalf("%s %s stays native with single sign-on configured", route.Method, route.Path)
		}
	}
}

func TestProfileScopedManagementWritesRecheckTheDevicesSelectionInsideTheirTransaction(t *testing.T) {
	guests := "0123456789abcdef0123456789abcdef"
	policy := `"name":"Guests","canRequest":true,"ageLimit":null,"isAdmin":false,"disabled":false,"requestLimit":20,"requiresApproval":false`
	cases := []struct {
		name, path, body, unchanged string
	}{
		{"change the password", "/api/household/password", `{"password":"correct horse battery","newPassword":"another long secret"}`, "SELECT COUNT(*) FROM devices"},
		{"revoke the other devices", "/api/household/devices", `{"action":"revoke-others","password":"correct horse battery"}`, "SELECT COUNT(*) FROM device_accounts"},
		{"create a household", "/api/manage/accounts", `{` + policy + `,"username":"newguests","password":"correct horse battery","newPassword":"guest household secret"}`, "SELECT COUNT(*) FROM accounts"},
		{"edit a household", "/api/manage/accounts/" + guests, `{` + strings.Replace(policy, `"Guests"`, `"Renamed"`, 1) + `,"password":"correct horse battery"}`, "SELECT COUNT(*) FROM accounts WHERE name='Renamed'"},
		{"reset a household's password", "/api/manage/accounts/" + guests + "/password", `{"password":"correct horse battery","newPassword":"replacement secret"}`, "SELECT COUNT(*) FROM accounts WHERE password='scrypt:x:y'"},
	}
	for _, c := range cases {
		for _, change := range []string{"'member'", "NULL"} {
			t.Run(c.name+" with the selection set to "+change, func(t *testing.T) {
				f := newFixture(t)
				withPassword(t, f)
				storetest.Exec(t, f.raw, "INSERT INTO accounts (id, username, name, password) VALUES (?, 'guests', 'Guests', 'scrypt:x:y')", guests)
				storetest.Exec(t, f.raw, "INSERT INTO profiles (id, account_id, name, avatar, is_manager) VALUES ('guest', ?, 'Guests', 'amber', 1)", guests)
				before := count(t, f, c.unchanged)
				events := count(t, f, "SELECT COUNT(*) FROM identity_events")
				got := changedAfterTheVerification(t, f, []string{"UPDATE devices SET active_profile_id=" + change + " WHERE token='" + api.Digest(ownerToken) + "'"}, "POST", c.path, c.body)
				expect(t, got.status, got.body, 409, `{"error":"`+api.MessageProfileSwitched+`"}`)
				if after := count(t, f, c.unchanged); after != before {
					t.Fatalf("the write went ahead after the selection changed: %d then %d", before, after)
				}
				if count(t, f, "SELECT COUNT(*) FROM identity_events") != events {
					t.Fatal("the write was audited after the selection changed")
				}
			})
		}
	}
}
