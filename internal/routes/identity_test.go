package routes

import (
	"encoding/json"
	"os"
	"testing"

	"lantern/internal/api"
	"lantern/internal/store/storetest"
)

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
