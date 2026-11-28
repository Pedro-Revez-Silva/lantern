package routes

import (
	"encoding/json"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
)

func TestProfileSelectionBuildsBootstrapAfterCommit(t *testing.T) {
	var f *fixture
	var committed atomic.Bool
	f = newFixtureWithClock(t, nodeenv.Options{}, func() time.Time {
		if f != nil {
			var selected string
			err := f.raw.QueryRow("SELECT active_profile_id FROM devices WHERE token=?", api.Digest(ownerToken)).Scan(&selected)
			committed.Store(err == nil && selected == "member")
		}
		return time.UnixMilli(now)
	})
	status, body := f.send("POST", "/api/profiles/select", ownerToken, `{"profileId":"member"}`)
	if status != 200 {
		t.Fatalf("select profile: %d %s", status, body)
	}
	if !committed.Load() {
		t.Fatal("the profile selection was invisible to another connection when bootstrap read its profiles")
	}
	status, snapshot := f.send("GET", "/api/bootstrap", ownerToken, "")
	expect(t, status, snapshot, 200, body)
}

func nodeHash(t *testing.T, secret string) string {
	t.Helper()
	raw, err := os.ReadFile("../api/testdata/node-scrypt.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Variant string   `json:"variant"`
		Secret  []uint16 `json:"secret"`
		Encoded string   `json:"encoded"`
		Matches bool     `json:"matches"`
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		units := make([]rune, len(c.Secret))
		for i, u := range c.Secret {
			units[i] = rune(u)
		}
		if c.Variant == "stored" && c.Matches && string(units) == secret {
			return c.Encoded
		}
	}
	t.Fatalf("no Node hash for the requested secret")
	return ""
}

func activeProfile(t *testing.T, f *fixture) any {
	t.Helper()
	var active any
	if err := f.raw.QueryRow("SELECT active_profile_id FROM devices WHERE token=?", api.Digest(ownerToken)).Scan(&active); err != nil {
		t.Fatal(err)
	}
	return active
}

func TestProfileSelectionRechecksThePINInsideItsTransaction(t *testing.T) {
	f := newFixture(t)
	pin, other := nodeHash(t, "2468"), nodeHash(t, "correct horse battery")
	storetest.Exec(t, f.raw, "UPDATE profiles SET pin=? WHERE id='member'", pin)
	got := changedBeforeTheWrite(t, f, []string{"UPDATE profiles SET pin='" + other + "' WHERE id='member'"}, "POST", "/api/profiles/select", `{"profileId":"member","pin":"2468"}`)
	expect(t, got.status, got.body, 403, `{"error":"This profile changed. Choose it again."}`)
	if active := activeProfile(t, f); active != "owner" {
		t.Fatalf("the selection moved to %v after the PIN changed", active)
	}
}

func TestPairingApprovalRechecksThePasswordInsideItsTransaction(t *testing.T) {
	f := newFixture(t)
	password, other := nodeHash(t, "correct horse battery"), nodeHash(t, "2468")
	storetest.Exec(t, f.raw, "UPDATE accounts SET password=? WHERE id='home'", password)
	storetest.Exec(t, f.raw, "INSERT INTO tv_pairing VALUES ('pairing-hash', 'ABCDEFGH', 'Den TV', ?, NULL)", now+600000)
	got := changedAfterTheVerification(t, f, []string{"UPDATE accounts SET password='" + other + "' WHERE id='home'"}, "POST", "/api/tv-pairing/approve", `{"code":"ABCDEFGH","password":"correct horse battery"}`)
	expect(t, got.status, got.body, 403, `{"error":"Household access changed. Sign in again."}`)
	if n := count(t, f, "SELECT COUNT(*) FROM tv_pairing WHERE approved_account_id IS NOT NULL") + count(t, f, "SELECT COUNT(*) FROM native_devices") + count(t, f, "SELECT COUNT(*) FROM identity_events WHERE kind='tv-paired'"); n != 0 {
		t.Fatalf("%d rows were written after the password changed", n)
	}
}
