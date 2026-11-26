package routes

import (
	"testing"

	"lantern/internal/api"
	"lantern/internal/store/storetest"
)

func TestWatchlistWritesAreAuthorisedInsideTheirTransaction(t *testing.T) {
	f := newFixture(t)
	seedTitle(t, f, "film", 16)
	device := "'" + api.Digest(ownerToken) + "'"
	got := changedBeforeTheWrite(t, f, []string{"UPDATE devices SET active_profile_id='member' WHERE token=" + device}, "POST", "/api/list/film", "")
	expect(t, got.status, got.body, 409, `{"error":"The active profile changed."}`)
	storetest.Exec(t, f.raw, "UPDATE devices SET active_profile_id='owner' WHERE token="+device)
	got = changedBeforeTheWrite(t, f, []string{"UPDATE accounts SET age_limit=12 WHERE id='home'"}, "POST", "/api/titles/film/watch-later", `{"saved":true}`)
	expect(t, got.status, got.body, 404, `{"error":"This title is not available for this profile."}`)
	if n := count(t, f, "SELECT COUNT(*) FROM watchlist") + count(t, f, "SELECT COUNT(*) FROM watch_later_native_events"); n != 0 {
		t.Fatalf("%d rows were written after access changed", n)
	}
}
