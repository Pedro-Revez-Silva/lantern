package routes

import (
	"errors"
	"net/http"
	"strings"
	"sync"
	"testing"

	"lantern/internal/api"
	"lantern/internal/store/storetest"
)

func TestActivityCursorsAreTheOnesNodeIssues(t *testing.T) {
	for _, c := range []struct {
		list    string
		context any
		at, id  string
		node    string
	}{
		{"history", profileContext{"owner", float64(16)}, "2026-11-01 09:00:00", "vs-1", "eyJ2IjoxLCJzIjoiNWZhMDRjZGNmZDdkNDZmNzExYTAxMTlkNGM4ZDAxNjk4MTdhMjJmNWViMGVhYzUyNzZmNjE0MGY4YmUyZjMxYyIsImF0IjoiMjAyNi0xMS0wMSAwOTowMDowMCIsImlkIjoidnMtMSJ9"},
		{"issues", issueContext{"owner", "home", nil, true}, "2026-11-01 09:00:00", "i-1", "eyJ2IjoxLCJzIjoiYTAwOWE4MjQ0MDI3NmQ1Nzk1MTc1ZDE5YzJmOWM2MGNmODQ5YWI2ZjNiY2EwODUxZjdmNzZmOTIxNzFlNzZkMyIsImF0IjoiMjAyNi0xMS0wMSAwOTowMDowMCIsImlkIjoiaS0xIn0"},
	} {
		got, err := encodeCursor(c.list, c.context, c.at, c.id)
		if err != nil || got != c.node {
			t.Errorf("%s cursor = %q, %v; Node issues %q", c.list, got, err, c.node)
		}
		decoded, err := decodeCursor(c.list, c.context, c.node, true)
		if err != nil || decoded.at != c.at || decoded.id != c.id {
			t.Errorf("decoding Node's %s cursor gave %+v, %v", c.list, decoded, err)
		}
	}
}

func TestMalformedAndForeignCursorsAreRefusedLikeNode(t *testing.T) {
	context := profileContext{"owner", float64(16)}
	valid, err := encodeCursor("history", context, "2026-11-01 09:00:00", "vs-1")
	if err != nil {
		t.Fatal(err)
	}
	foreign, err := encodeCursor("notifications", context, "2026-11-01 09:00:00", "vs-1")
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		name, raw string
		status    int
	}{
		{"empty", "", 400},
		{"outside the alphabet", "ab+c", 400},
		{"too long", strings.Repeat("A", 513), 400},
		{"not JSON", "aGVsbG8", 400},
		{"another list", foreign, 409},
		{"a stray trailing character", valid + "A", 0},
	} {
		_, err := decodeCursor("history", context, c.raw, true)
		var known *api.Error
		switch {
		case c.status == 0 && err != nil:
			t.Errorf("%s: %v; Node's base64url decoder ignores a lone trailing character", c.name, err)
		case c.status != 0 && (!errors.As(err, &known) || known.Status != c.status):
			t.Errorf("%s: got %v, want status %d", c.name, err, c.status)
		}
	}
}

func TestConcurrentInboxReadsMaterializeEachEventOnce(t *testing.T) {
	f := newFixture(t)
	storetest.Exec(t, f.raw, "INSERT INTO titles (id, name, age_rating) VALUES ('film', 'Film', 10)")
	for _, id := range []string{"e1", "e2", "e3"} {
		storetest.Exec(t, f.raw, "INSERT INTO request_events (id, title_id, profile_id, kind) VALUES (?, 'film', 'owner', 'approved')", id)
	}
	var wait sync.WaitGroup
	statuses := make(chan int, 16)
	for range 16 {
		wait.Go(func() {
			status, _ := f.send(http.MethodGet, "/api/notifications", ownerToken, "")
			statuses <- status
		})
	}
	wait.Wait()
	close(statuses)
	for status := range statuses {
		if status != http.StatusOK && status != http.StatusServiceUnavailable {
			t.Errorf("an inbox read answered %d", status)
		}
	}
	var count int
	if err := f.raw.QueryRow("SELECT COUNT(*) FROM notifications WHERE profile_id='owner' AND kind='request'").Scan(&count); err != nil || count != 3 {
		t.Fatalf("%d request notifications after concurrent reads (%v); want one per event", count, err)
	}
}

func TestARequestScopeThatIsNotAListFailsWhereNodeThrows(t *testing.T) {
	for _, c := range []struct {
		name, kind, seasons string
		episode, season     bool
		status              int
	}{
		{"series with an episode, object scope", "series", `{"a":1}`, true, false, http.StatusInternalServerError},
		{"series with a season summary, number scope", "series", `5`, false, true, http.StatusInternalServerError},
		{"series with an episode, string scope", "series", `"1"`, true, false, http.StatusInternalServerError},
		{"series with neither, object scope", "series", `{"a":1}`, false, false, http.StatusOK},
		{"movie, object scope", "movie", `{"a":1}`, false, false, http.StatusOK},
		{"movie, number scope", "movie", `5`, false, false, http.StatusOK},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := newFixture(t)
			storetest.Exec(t, f.raw, "INSERT INTO titles (id, kind, name, genres, age_rating) VALUES ('t', ?, 'T', '[]', 10)", c.kind)
			if c.episode {
				storetest.Exec(t, f.raw, "INSERT INTO episodes (id, title_id, season, number, name) VALUES ('e', 't', 1, 1, 'E')")
			}
			if c.season {
				storetest.Exec(t, f.raw, "INSERT INTO title_seasons (title_id, number, name, episode_count, loaded) VALUES ('t', 1, 'S', 2, 1)")
			}
			storetest.Exec(t, f.raw, "INSERT INTO interests (id, profile_id, title_id) VALUES ('i', 'owner', 't')")
			storetest.Exec(t, f.raw, "INSERT INTO request_decisions (interest_id, state, seasons) VALUES ('i', 'approved', ?)", c.seasons)
			if status, body := f.send(http.MethodGet, "/api/notifications", ownerToken, ""); status != c.status {
				t.Fatalf("answered %d %s; Node's inbox gives %d for this case", status, body, c.status)
			}
		})
	}
}

func TestARowWhoseOwnIDNamesAHiddenTitleIsHiddenLikeNodesLibraryHidden(t *testing.T) {
	f := scopedCatalogue(t)
	storetest.Exec(t, f.raw, "INSERT INTO issues (id, profile_id, title_id, category, description) VALUES ('alpha', 'member', 'bravo', 'other', 'Collides with a hidden title')")
	storetest.Exec(t, f.raw, "INSERT INTO issues (id, profile_id, title_id, category, description) VALUES ('plain', 'member', 'bravo', 'other', 'An ordinary report')")
	storetest.Exec(t, f.raw, "INSERT INTO request_events (id, title_id, profile_id, kind) VALUES ('alpha', 'bravo', 'member', 'approved'), ('plain-event', 'bravo', 'member', 'approved')")
	if status, _ := f.send(http.MethodGet, "/api/activity/issues/alpha", memberToken, ""); status != http.StatusNotFound {
		t.Errorf("issue detail answered %d; Node hides a row whose id is a hidden title", status)
	}
	if status, _ := f.send(http.MethodGet, "/api/activity/issues", memberToken, ""); status != http.StatusNotFound {
		t.Errorf("issue page answered %d; Node's page loads each report through issueRow, which refuses the whole page", status)
	}
	if status, body := f.send(http.MethodGet, "/api/notifications", memberToken, ""); status != http.StatusOK || strings.Count(body, `"kind":"request"`) != 1 {
		t.Errorf("inbox: %d %s", status, body)
	}
}
