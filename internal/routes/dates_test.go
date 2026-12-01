package routes

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"lantern/internal/nodeenv"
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

func TestStandaloneChecksMetadataDatesOnlyWhenReturningMetadata(t *testing.T) {
	f := newFixtureWith(t, nodeenv.Options{Standalone: true})
	seedTVGuide(t, f,
		"INSERT INTO titles (id,name,kind,age_rating) VALUES ('film','Film','movie',10),('other','Other','movie',15)",
		`INSERT INTO title_metadata (title_id,kind,provider_id,details) VALUES ('other','movie',12,'{"refreshedAt":"January 2, 2025"}')`,
	)
	for _, tc := range []struct {
		method, path, token, body, want string
		status                          int
	}{
		{"GET", "/api/titles/film", memberToken, "", `"name":"Film"`, 200},
		{"GET", "/api/titles/other", memberToken, "", `"error":"This title is not available for this profile."`, 404},
		{"GET", "/api/catalogue/page?q=Film", memberToken, "", `"name":"Film"`, 200},
		{"GET", "/api/catalogue/page?q=Other", ownerToken, "", `"name":"Other"`, 200},
		{"GET", "/api/catalogue?q=Film", ownerToken, "", `"name":"Film"`, 200},
		{"POST", "/api/watched/film", memberToken, `{"watched":true}`, `{"ok":true}`, 200},
		{"POST", "/api/watched/other", ownerToken, `{"watched":true}`, `{"ok":true}`, 200},
		{"GET", "/api/titles/other", ownerToken, "", `"code":"standalone-data-unavailable"`, 409},
		{"GET", "/api/catalogue?q=Other", ownerToken, "", `"code":"standalone-data-unavailable"`, 409},
	} {
		t.Run(tc.method+" "+tc.path+"/"+tc.token[:1], func(t *testing.T) {
			status, body := f.send(tc.method, tc.path, tc.token, tc.body)
			if status != tc.status || !strings.Contains(body, tc.want) {
				t.Fatalf("answered %d %s; want %d with %s", status, body, tc.status, tc.want)
			}
		})
	}
}

func TestMetadataDateRefusalDoesNotCommitCollectionOrPlaylistChanges(t *testing.T) {
	f := newFixtureWith(t, nodeenv.Options{Standalone: true})
	seedTVGuide(t, f,
		"INSERT INTO titles (id,name,kind,age_rating) VALUES ('film','Film','movie',10),('other','Other','movie',10)",
		`INSERT INTO title_metadata (title_id,kind,provider_id,details) VALUES ('other','movie',12,'{"refreshedAt":"January 2, 2025"}')`,
	)
	seedCollection(t, f, collectionA, "owner")
	seedPlaylist(t, f, playlistA, "owner")
	for _, tc := range []struct {
		path, input, check string
	}{
		{"/api/collections/" + collectionA + "/titles/other", `{"included":true}`, "collection_titles"},
		{"/api/playlists/" + playlistA + "/entries", `{"titleId":"other","revision":1}`, "playlist_entries"},
	} {
		status, body := f.send(http.MethodPost, tc.path, ownerToken, tc.input)
		if status != 409 || !strings.Contains(body, `"code":"standalone-data-unavailable"`) || count(t, f, "SELECT COUNT(*) FROM "+tc.check) != 0 {
			t.Fatalf("%s wrote or answered unexpectedly: %d %s", tc.path, status, body)
		}
	}
	status, _ := f.send(http.MethodPost, "/api/collections/"+collectionA+"/titles/film", ownerToken, `{"included":true}`)
	if status != 200 {
		t.Fatalf("add film to collection: %d", status)
	}
	status, _ = f.send(http.MethodPost, "/api/playlists/"+playlistA+"/entries", ownerToken, `{"titleId":"film","revision":1}`)
	if status != 200 {
		t.Fatalf("add film to playlist: %d", status)
	}
}
