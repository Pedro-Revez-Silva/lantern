package routes

import (
	"encoding/json"
	"net/http"
	"slices"
	"testing"

	"lantern/internal/api"
	"lantern/internal/store/storetest"
)

func ownerDevice() string {
	return "UPDATE devices SET active_profile_id='member' WHERE token='" + api.Digest(ownerToken) + "'"
}

func seedCollection(t *testing.T, f *fixture, id, profile string, titles ...string) {
	t.Helper()
	storetest.Exec(t, f.raw, "INSERT INTO collections (id,profile_id,name,description,created_at,updated_at) VALUES (?,?,?,'',1,1)", id, profile, "Collection "+id[:4])
	for i, title := range titles {
		storetest.Exec(t, f.raw, "INSERT INTO collection_titles VALUES (?,?,?)", id, title, i+1)
	}
}

func seedPlaylist(t *testing.T, f *fixture, id, profile string, titles ...string) {
	t.Helper()
	storetest.Exec(t, f.raw, "INSERT INTO playlists (id,profile_id,name,description,revision,created_at,updated_at) VALUES (?,?,'List','',1,1,1)", id, profile)
	for i, title := range titles {
		storetest.Exec(t, f.raw, "INSERT INTO playlist_entries (id,playlist_id,position,title_id,episode_id,added_at) VALUES (?,?,?,?,NULL,1)", id+"-"+string(rune('a'+i)), id, i+1, title)
	}
}

const (
	collectionA = "c0000000000000000000000000000001"
	collectionB = "c0000000000000000000000000000002"
	playlistA   = "d0000000000000000000000000000001"
	playlistB   = "d0000000000000000000000000000002"
)

func TestCollectionWritesAreAuthorisedInsideTheirTransaction(t *testing.T) {
	f := newFixture(t)
	seedTitle(t, f, "film", 10)
	seedCollection(t, f, collectionA, "owner")
	got := changedBeforeTheWrite(t, f, []string{ownerDevice()}, "POST", "/api/collections", `{"name":"New"}`)
	expect(t, got.status, got.body, 409, `{"error":"The active profile changed."}`)
	storetest.Exec(t, f.raw, "UPDATE devices SET active_profile_id='owner' WHERE token='"+api.Digest(ownerToken)+"'")
	got = changedBeforeTheWrite(t, f, []string{"UPDATE accounts SET age_limit=6 WHERE id='home'"}, "POST", "/api/collections/"+collectionA+"/titles/film", `{"included":true}`)
	expect(t, got.status, got.body, 404, `{"error":"This title is not available for this profile."}`)
	storetest.Exec(t, f.raw, "UPDATE accounts SET age_limit=16 WHERE id='home'")
	got = changedBeforeTheWrite(t, f, []string{"UPDATE collections SET archived_at=5 WHERE id='" + collectionA + "'"}, "POST", "/api/collections/"+collectionA+"/titles/film", `{"included":true}`)
	expect(t, got.status, got.body, 409, `{"error":"Restore this collection before changing its titles."}`)
	if n := count(t, f, "SELECT COUNT(*) FROM collection_titles") + count(t, f, "SELECT COUNT(*) FROM collections WHERE name='New'"); n != 0 {
		t.Fatalf("%d rows were written after access changed", n)
	}
}

func TestPlaylistWritesCheckTheRevisionInsideTheirTransaction(t *testing.T) {
	f := newFixture(t)
	seedTitle(t, f, "film", 10)
	storetest.Exec(t, f.raw, "UPDATE titles SET kind='movie' WHERE id='film'")
	seedPlaylist(t, f, playlistA, "owner")
	got := changedBeforeTheWrite(t, f, []string{"UPDATE playlists SET revision=2 WHERE id='" + playlistA + "'"}, "POST", "/api/playlists/"+playlistA+"/entries", `{"titleId":"film","revision":1}`)
	expect(t, got.status, got.body, 409, `{"error":"This playlist changed since you opened it. Refresh and try again."}`)
	got = changedBeforeTheWrite(t, f, []string{"UPDATE accounts SET age_limit=6 WHERE id='home'"}, "POST", "/api/playlists/"+playlistA+"/entries", `{"titleId":"film","revision":2}`)
	expect(t, got.status, got.body, 404, `{"error":"This title is not available for this profile."}`)
	if n := count(t, f, "SELECT COUNT(*) FROM playlist_entries"); n != 0 {
		t.Fatalf("%d entries were written", n)
	}
}

func TestMarkingWatchedRechecksTheTitleInsideItsTransaction(t *testing.T) {
	f := newFixture(t)
	seedTitle(t, f, "film", 10)
	got := changedBeforeTheWrite(t, f, []string{"UPDATE accounts SET age_limit=6 WHERE id='home'"}, "POST", "/api/watched/film", `{"watched":true}`)
	expect(t, got.status, got.body, 404, `{"error":"This title is not available for this profile."}`)
	if n := count(t, f, "SELECT COUNT(*) FROM progress") + count(t, f, "SELECT COUNT(*) FROM viewing_sessions"); n != 0 {
		t.Fatalf("%d rows were written for a hidden title", n)
	}
	storetest.Exec(t, f.raw, "UPDATE accounts SET age_limit=16 WHERE id='home'")
	status, body := f.send("POST", "/api/watched/film", ownerToken, `{"watched":true}`)
	expect(t, status, body, 200, `{"ok":true}`)
	if n := count(t, f, "SELECT COUNT(*) FROM progress WHERE item_id='film' AND completed=1") + count(t, f, "SELECT COUNT(*) FROM viewing_sessions WHERE source='manual' AND completed=1"); n != 2 {
		t.Fatalf("%d rows, want one progress row and one manual viewing", n)
	}
}

func TestRequestReviewsAreDecidedInsideTheirTransaction(t *testing.T) {
	f := newFixture(t)
	seedTitle(t, f, "film", 10)
	storetest.Exec(t, f.raw, "INSERT INTO interests (id,profile_id,title_id) VALUES ('ask','member','film')")
	storetest.Exec(t, f.raw, "INSERT INTO request_decisions (interest_id,state) VALUES ('ask','pending')")
	got := changedBeforeTheWrite(t, f, []string{"UPDATE interests SET withdrawn=1 WHERE id='ask'"}, "POST", "/api/manage/review/ask", `{"state":"approved"}`)
	expect(t, got.status, got.body, 409, `{"error":"This request was withdrawn."}`)
	storetest.Exec(t, f.raw, "UPDATE interests SET withdrawn=0 WHERE id='ask'")
	got = changedBeforeTheWrite(t, f, []string{"INSERT INTO request_import_holds (interest_id,source,instance_id,migration_id,requested_at,decision_state,decision_seasons,decision_updated_at,quality,source_statuses,created_at) SELECT id,'seerr','i','m',requested_at,'pending','null','x','standard','[]',1 FROM interests WHERE id='ask'"}, "POST", "/api/manage/review/ask", `{"state":"approved"}`)
	if got.status != 503 {
		t.Fatalf("a hold that appeared before the write: %d %s, want 503 so the retry goes to Node", got.status, got.body)
	}
	storetest.Exec(t, f.raw, "DELETE FROM request_import_holds")
	got = changedBeforeTheWrite(t, f, []string{"UPDATE accounts SET is_admin=0 WHERE id='home'"}, "POST", "/api/manage/review/ask", `{"state":"approved"}`)
	expect(t, got.status, got.body, 403, `{"error":"This action requires the household owner."}`)
	got = changedBeforeTheWrite(t, f, []string{"UPDATE accounts SET is_admin=0 WHERE id='home'"}, "POST", "/api/manage/policy/home", `{"requiresApproval":true}`)
	expect(t, got.status, got.body, 403, `{"error":"This action requires the household owner."}`)
	if n := count(t, f, "SELECT COUNT(*) FROM request_events") + count(t, f, "SELECT COUNT(*) FROM request_decisions WHERE state<>'pending'") + count(t, f, "SELECT COUNT(*) FROM request_policies"); n != 0 {
		t.Fatalf("%d rows were written after the review was refused", n)
	}
}

func TestCollectionAndPlaylistBodiesLeaveOutWhatTheProfileCannotSee(t *testing.T) {
	f := scopedCatalogue(t)
	seedCollection(t, f, collectionA, "member", "alpha", "bravo", "charlie", "delta", "echo")
	seedCollection(t, f, collectionB, "owner", "alpha", "bravo")
	seedPlaylist(t, f, playlistA, "member", "alpha", "bravo", "charlie", "echo")
	seedPlaylist(t, f, playlistB, "owner", "alpha")
	storetest.Exec(t, f.raw, "UPDATE titles SET kind='movie'")
	var details struct {
		Count  int `json:"count"`
		Titles []struct {
			ID string `json:"id"`
		} `json:"titles"`
	}
	status, body := f.send("GET", "/api/collections/"+collectionA, memberToken, "")
	if status != 200 || json.Unmarshal([]byte(body), &details) != nil {
		t.Fatalf("%d %s", status, body)
	}
	var ids []string
	for _, title := range details.Titles {
		ids = append(ids, title.ID)
	}
	if details.Count != 2 || !slices.Equal(ids, []string{"bravo", "echo"}) {
		t.Errorf("member collection: count %d titles %v", details.Count, ids)
	}
	if status, body := f.send("GET", "/api/collections/"+collectionB, memberToken, ""); status != 404 {
		t.Errorf("another profile's collection: %d %s", status, body)
	}
	var list []struct {
		Count int `json:"count"`
	}
	status, body = f.send("GET", "/api/collections", memberToken, "")
	if status != 200 || json.Unmarshal([]byte(body), &list) != nil || len(list) != 1 || list[0].Count != 2 {
		t.Errorf("member collections: %d %s", status, body)
	}
	var playlist struct {
		Count   int `json:"count"`
		Entries []struct {
			Title struct {
				ID string `json:"id"`
			} `json:"title"`
		} `json:"entries"`
	}
	status, body = f.send("GET", "/api/playlists/"+playlistA, memberToken, "")
	if status != 200 || json.Unmarshal([]byte(body), &playlist) != nil {
		t.Fatalf("%d %s", status, body)
	}
	ids = nil
	for _, entry := range playlist.Entries {
		ids = append(ids, entry.Title.ID)
	}
	if playlist.Count != 2 || !slices.Equal(ids, []string{"bravo", "echo"}) {
		t.Errorf("member playlist: count %d entries %v", playlist.Count, ids)
	}
	if status, body := f.send("GET", "/api/playlists/"+playlistB, memberToken, ""); status != 404 {
		t.Errorf("another profile's playlist: %d %s", status, body)
	}
}

func TestACollectionChangeIsStoredEvenWhenItsResponseCannotBeBuiltLikeNode(t *testing.T) {
	f := newFixture(t)
	storetest.Exec(t, f.raw, "INSERT INTO titles (id, name, genres, age_rating) VALUES ('broken', 'Broken', '{', 10), ('family', 'Family', '[]', 6)")
	seedCollection(t, f, collectionA, "owner", "broken")
	status, body := f.send(http.MethodPost, "/api/collections/"+collectionA, ownerToken, `{"name":"Renamed","description":"","archived":false}`)
	if status != http.StatusInternalServerError {
		t.Fatalf("answered %d %s; the malformed title makes the response fail on Node too", status, body)
	}
	var name string
	if err := f.raw.QueryRow("SELECT name FROM collections WHERE id=?", collectionA).Scan(&name); err != nil || name != "Renamed" {
		t.Fatalf("stored %q (%v); Node commits the edit before building the response", name, err)
	}
	status, body = f.send(http.MethodPost, "/api/collections/"+collectionA+"/titles/family", ownerToken, `{"included":true}`)
	if status != http.StatusInternalServerError {
		t.Fatalf("answered %d %s for the title change", status, body)
	}
	var added int
	if err := f.raw.QueryRow("SELECT COUNT(*) FROM collection_titles WHERE collection_id=? AND title_id='family'", collectionA).Scan(&added); err != nil || added != 1 {
		t.Fatalf("stored %d rows (%v); Node commits the title change before building the response", added, err)
	}
}

func TestAPlaylistEditIsStoredEvenWhenItsResponseCannotBeBuiltLikeNode(t *testing.T) {
	f := newFixture(t)
	storetest.Exec(t, f.raw, "INSERT INTO titles (id, name, genres, age_rating) VALUES ('broken', 'Broken', '{', 10)")
	seedPlaylist(t, f, playlistA, "owner", "broken")
	status, body := f.send(http.MethodPost, "/api/playlists/"+playlistA, ownerToken, `{"name":"Renamed","description":"","revision":1}`)
	if status != http.StatusInternalServerError {
		t.Fatalf("answered %d %s; the malformed entry title makes the response fail on Node too", status, body)
	}
	var name string
	var revision int
	if err := f.raw.QueryRow("SELECT name, revision FROM playlists WHERE id=?", playlistA).Scan(&name, &revision); err != nil || name != "Renamed" || revision != 2 {
		t.Fatalf("stored %q at revision %d (%v); Node commits the edit before building the response", name, revision, err)
	}
}

func TestNativeRoutesClaimNodeWriteAliases(t *testing.T) {
	f := newFixture(t)
	storetest.Exec(t, f.raw, "INSERT INTO titles(id,name,kind,age_rating) VALUES ('fixture','Fixture','movie',7)")
	storetest.Exec(t, f.raw, "INSERT INTO interests(id,profile_id,title_id) VALUES ('fixture-request','member','fixture')")
	for _, tc := range []struct {
		path, body string
	}{
		{"/api/watched/fixture", `{"watched":true}`},
		{"/api/manage/review/fixture-request", `{"state":"approved"}`},
		{"/api/manage/policy/home", `{"requiresApproval":true}`},
	} {
		t.Run(tc.path, func(t *testing.T) {
			for _, suffix := range []string{"", "/extra", "//extra/again"} {
				status, body := f.send("POST", tc.path+suffix, ownerToken, tc.body)
				expect(t, status, body, 200, `{"ok":true}`)
			}
		})
	}
	for _, path := range []string{"/api/manage/review//extra", "/api/manage/policy//extra"} {
		status, body := f.send("POST", path, ownerToken, `{"state":"approved","requiresApproval":true}`)
		if status != 404 {
			t.Errorf("empty target for %s: %d %s", path, status, body)
		}
	}
}
