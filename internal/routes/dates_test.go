package routes

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"lantern/internal/store/storetest"
)

func TestStoredMetadataDatesAreKeptAsNodeKeepsThemOrLeftToNode(t *testing.T) {
	for _, c := range []struct {
		stored, want string
		status       int
	}{
		{"2026-01-02T03:04:05.000Z", `"refreshedAt":"2026-01-02T03:04:05.000Z"`, 200},
		{"Thu, 02 Jan 2025 03:04:05 GMT", `"refreshedAt":"Thu, 02 Jan 2025 03:04:05 GMT"`, 200},
		{"2025-02-30T00:00:00Z", `"refreshedAt":"2025-02-30T00:00:00Z"`, 200},
		{"2025-01-01T00:00:00+99:00", `"refreshedAt":""`, 200},
		{"2025-01-01T00:00Z", `"refreshedAt":"2025-01-01T00:00Z"`, 200},
		{"January 2, 2025", "", http.StatusTeapot},
	} {
		t.Run(c.stored, func(t *testing.T) {
			f := newFixture(t)
			storetest.Exec(t, f.raw, "INSERT INTO titles (id, name, genres, age_rating) VALUES ('film', 'Film', '[]', 10)")
			storetest.Exec(t, f.raw, "INSERT INTO title_metadata (title_id, kind, provider_id, details) VALUES ('film', 'movie', 12, json_object('refreshedAt', ?))", c.stored)
			status, body := f.send(http.MethodGet, "/api/titles/film", ownerToken, "")
			if status != c.status || !strings.Contains(body, c.want) {
				t.Fatalf("answered %d %s; want %d with %s", status, body, c.status, c.want)
			}
		})
	}
}

func TestMinutePrecisionRequestTimesResetTheAllowanceAsV8ParsesThem(t *testing.T) {
	f := newFixture(t)
	requested := time.Now().UTC().Add(-time.Hour).Truncate(time.Minute)
	stored := requested.Format("2006-01-02 15:04")
	resets := requested.Add(24 * time.Hour).Format("2006-01-02T15:04:05.000Z")
	storetest.Exec(t, f.raw, "INSERT INTO titles (id, name, genres, age_rating) VALUES ('film', 'Film', '[]', 10)")
	storetest.Exec(t, f.raw, "INSERT INTO interests (id, profile_id, title_id, requested_at) VALUES ('i', 'owner', 'film', ?)", stored)
	storetest.Exec(t, f.raw, "INSERT INTO request_events (id, title_id, profile_id, kind, occurred_at) VALUES ('e', 'film', 'owner', 'requested', ?)", stored)
	status, body := f.send(http.MethodGet, "/api/requests/allowance", ownerToken, "")
	if status != http.StatusOK || !strings.Contains(body, `"resetsAt":"`+resets+`"`) {
		t.Fatalf("answered %d %s; want resetsAt %s", status, body, resets)
	}
}
