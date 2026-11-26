package routes

import (
	"testing"

	"lantern/internal/api"
	"lantern/internal/store/storetest"
)

func TestTasteWritesAreAuthorisedInsideTheirTransaction(t *testing.T) {
	f := newFixture(t)
	seedTitle(t, f, "film", 16)
	device := "'" + api.Digest(ownerToken) + "'"
	written := func() int {
		return count(t, f, "SELECT COUNT(*) FROM recommendation_feedback") + count(t, f, "SELECT COUNT(*) FROM favorites") + count(t, f, "SELECT COUNT(*) FROM taste_choice_events")
	}
	for _, c := range []struct{ path, body string }{
		{"/api/recommendations/film/feedback", `{"signal":"hide"}`},
		{"/api/titles/film/taste", `{"taste":"like"}`},
		{"/api/favorites/film", `{"favorite":true}`},
	} {
		got := changedBeforeTheWrite(t, f, []string{"UPDATE devices SET active_profile_id='member' WHERE token=" + device}, "POST", c.path, c.body)
		expect(t, got.status, got.body, 409, `{"error":"The active profile changed."}`)
		storetest.Exec(t, f.raw, "UPDATE devices SET active_profile_id='owner' WHERE token="+device)
		got = changedBeforeTheWrite(t, f, []string{"UPDATE accounts SET age_limit=12 WHERE id='home'"}, "POST", c.path, c.body)
		expect(t, got.status, got.body, 404, `{"error":"This title is not available for this profile."}`)
		storetest.Exec(t, f.raw, "UPDATE accounts SET age_limit=16 WHERE id='home'")
		if n := written(); n != 0 {
			t.Fatalf("%s: %d rows were written after access changed", c.path, n)
		}
	}
}

func TestTasteWritesKeepNodesRows(t *testing.T) {
	f := newFixture(t)
	seedTitle(t, f, "film", 16)
	status, body := f.send("POST", "/api/titles/film/taste", ownerToken, `{"taste":"like"}`)
	expect(t, status, body, 200, `{"liked":true,"recommendationSignal":"like"}`)
	status, body = f.send("POST", "/api/recommendations/film/feedback", ownerToken, `{"signal":"hide"}`)
	expect(t, status, body, 200, `{"signal":"hide"}`)
	status, body = f.send("POST", "/api/titles/film/taste", ownerToken, `{"taste":"none"}`)
	expect(t, status, body, 200, `{"liked":false,"recommendationSignal":null}`)
	status, body = f.send("POST", "/api/favorites/film/anything", ownerToken, `{"favorite":true,"extra":1}`)
	expect(t, status, body, 200, `{"ok":true}`)
	if n := count(t, f, "SELECT COUNT(*) FROM favorites WHERE profile_id='owner' AND title_id='film'") + count(t, f, "SELECT COUNT(*) FROM taste_choice_events WHERE profile_id='owner' AND title_id='film'"); n != 2 {
		t.Fatalf("%d rows, want a favourite and one taste choice", n)
	}
}
