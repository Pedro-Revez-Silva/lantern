package routes

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
)

type cataloguePage struct {
	Items []struct {
		ID        string `json:"id"`
		Available bool   `json:"available"`
	} `json:"items"`
	Total  int `json:"total"`
	Offset int `json:"offset"`
	Limit  int `json:"limit"`
}

type catalogueFacets struct {
	Genres    []string `json:"genres"`
	Years     []int    `json:"years"`
	Libraries []struct {
		ID string `json:"id"`
	} `json:"libraries"`
}

type libraryStatus struct {
	Libraries          []json.RawMessage `json:"libraries"`
	ConfigurationError *string           `json:"configurationError"`
	UnassignedFiles    int               `json:"unassignedFiles"`
	Files              int               `json:"files"`
}

func scopedCatalogue(t *testing.T) *fixture {
	t.Helper()
	root := t.TempDir()
	for _, name := range []string{"films/alpha.mp4", "kids/bravo.mp4", "films/charlie.mp4", "films/delta.mp4"} {
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("video"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	libraries := `[{"id":"films","name":"Films","path":"` + root + `/films","kind":"movies"},{"id":"kids","name":"Kids","path":"` + root + `/kids","kind":"movies"}]`
	f := newFixtureWith(t, nodeenv.Options{Media: media.Options{Libraries: libraries, PlaybackCacheRoot: root + "/cache/vod", LiveCacheRoot: root + "/cache/live"}})
	for _, title := range []struct {
		id, genre, library string
		year, rating       int
	}{
		{"alpha", "Drama", "films", 2001, 10},
		{"bravo", "Kids", "kids", 2002, 10},
		{"charlie", "Horror", "films", 2003, 16},
		{"delta", "Merged", "films", 2004, 10},
		{"echo", "Echo", "", 2005, 10},
	} {
		storetest.Exec(t, f.raw, "INSERT INTO titles (id, name, year, genres, age_rating) VALUES (?, ?, ?, ?, ?)", title.id, "Title "+title.id, title.year, `["`+title.genre+`"]`, title.rating)
		if title.library != "" {
			storetest.Exec(t, f.raw, "INSERT INTO files (id, title_id, path, mime, library_id) VALUES (?, ?, ?, 'video/mp4', ?)", "file-"+title.id, title.id, filepath.Join(root, title.library, title.id+".mp4"), title.library)
		}
		storetest.Exec(t, f.raw, "INSERT INTO watchlist (profile_id, title_id) VALUES ('member', ?)", title.id)
	}
	storetest.Exec(t, f.raw, "INSERT INTO title_consolidations (id, survivor_id, absorbed, digest, receipt, snapshot, actor_id, applied_at) VALUES ('merge', 'alpha', '[\"delta\"]', 'd', '{}', '{}', 'owner', 1)")
	storetest.Exec(t, f.raw, "INSERT INTO title_redirects (old_id, title_id, consolidation_id, created_at) VALUES ('delta', 'alpha', 'merge', 1)")
	storetest.Exec(t, f.raw, `INSERT INTO library_access_scopes (subject, subject_id, libraries, origin, revision, updated_at) VALUES ('profile', 'member', '["kids"]', 'native', 1, 1)`)
	return f
}

func decode[T any](t *testing.T, f *fixture, path, token string) T {
	t.Helper()
	status, body := f.send("GET", path, token, "")
	var value T
	if status != 200 {
		t.Fatalf("got %d %s", status, body)
	}
	if err := json.Unmarshal([]byte(body), &value); err != nil {
		t.Fatalf("%v: %s", err, body)
	}
	return value
}

func pageIDs(page cataloguePage) []string {
	var ids []string
	for _, item := range page.Items {
		ids = append(ids, item.ID)
	}
	return ids
}

func TestTheCataloguePageCountsOnlyWhatTheProfileCanSee(t *testing.T) {
	f := scopedCatalogue(t)
	for _, c := range []struct {
		token, query string
		total        int
		ids          []string
	}{
		{ownerToken, "", 4, []string{"echo", "charlie", "bravo", "alpha"}},
		{memberToken, "", 2, []string{"echo", "bravo"}},
		{memberToken, "?offset=1&limit=1", 2, []string{"bravo"}},
		{memberToken, "?offset=2", 2, nil},
		{memberToken, "?sourceLibrary=films", 0, nil},
		{memberToken, "?sourceLibrary=kids", 1, []string{"bravo"}},
		{memberToken, "?library=missing", 1, []string{"echo"}},
		{memberToken, "?q=alpha", 0, nil},
		{memberToken, "?genre=Horror", 0, nil},
	} {
		page := decode[cataloguePage](t, f, "/api/catalogue/page"+c.query, c.token)
		if page.Total != c.total || !slices.Equal(pageIDs(page), c.ids) {
			t.Errorf("%s: total %d ids %v, want %d %v", c.query, page.Total, pageIDs(page), c.total, c.ids)
		}
	}
}

func TestFacetsAndTheWatchlistLeaveOutHiddenTitles(t *testing.T) {
	f := scopedCatalogue(t)
	facets := decode[catalogueFacets](t, f, "/api/catalogue/facets", memberToken)
	if !slices.Equal(facets.Genres, []string{"Echo", "Kids"}) || !slices.Equal(facets.Years, []int{2005, 2002}) || len(facets.Libraries) != 1 || facets.Libraries[0].ID != "kids" {
		t.Errorf("member facets %+v", facets)
	}
	facets = decode[catalogueFacets](t, f, "/api/catalogue/facets", ownerToken)
	if !slices.Equal(facets.Genres, []string{"Drama", "Echo", "Horror", "Kids"}) || len(facets.Libraries) != 2 {
		t.Errorf("owner facets %+v", facets)
	}
	list := decode[[]struct {
		ID string `json:"id"`
	}](t, f, "/api/list", memberToken)
	var ids []string
	for _, title := range list {
		ids = append(ids, title.ID)
	}
	if !slices.Equal(ids, []string{"echo", "bravo"}) {
		t.Errorf("member watchlist %v", ids)
	}
}

func TestATitleOutsideTheProfilesViewIsNotFound(t *testing.T) {
	f := scopedCatalogue(t)
	for _, c := range []struct {
		token, id string
		status    int
	}{
		{memberToken, "alpha", 404},
		{memberToken, "charlie", 404},
		{memberToken, "delta", 404},
		{memberToken, "missing", 404},
		{memberToken, "bravo", 200},
		{memberToken, "echo", 200},
		{ownerToken, "charlie", 200},
		{ownerToken, "delta", 404},
	} {
		status, body := f.send("GET", "/api/titles/"+c.id, c.token, "")
		if status != c.status {
			t.Errorf("%s as %s: %d %s", c.id, c.token[:1], status, body)
		}
		if status == 404 && body != `{"error":"This title is not available for this profile."}` {
			t.Errorf("%s: %s", c.id, body)
		}
	}
}

func TestLibraryStatusShowsLibrariesOnlyToTheAdministrator(t *testing.T) {
	f := scopedCatalogue(t)
	status := decode[libraryStatus](t, f, "/api/library/status", ownerToken)
	if len(status.Libraries) != 2 || status.Files != 4 {
		t.Errorf("owner status %+v", status)
	}
	status = decode[libraryStatus](t, f, "/api/library/status", memberToken)
	if len(status.Libraries) != 0 || status.Files != 4 || status.UnassignedFiles != 0 {
		t.Errorf("member status %+v", status)
	}
}

func TestCataloguePageQueriesAreCheckedBeforeAnyRead(t *testing.T) {
	f := scopedCatalogue(t)
	for _, query := range []string{"unknown=1", "kind=movie&kind=movie", "offset=01", "offset=-1", "limit=0", "limit=61", "offset=1000001", "=x", "offset="} {
		status, body := f.send("GET", "/api/catalogue/page?"+query, ownerToken, "")
		want := `{"error":"Choose valid catalogue filters and one page."}`
		if query[:2] == "of" || query[:2] == "li" {
			want = `{"error":"Choose a valid catalogue page."}`
		}
		expect(t, status, body, 400, want)
	}
	page := decode[cataloguePage](t, f, "/api/catalogue/page?offset=1000000&limit=60", ownerToken)
	if page.Total != 4 || len(page.Items) != 0 || page.Offset != 1000000 || page.Limit != 60 {
		t.Errorf("last page %+v", page)
	}
}

func TestOneUnreadableTitleFailsTheWholeCatalogueLikeNode(t *testing.T) {
	f := scopedCatalogue(t)
	storetest.Exec(t, f.raw, "UPDATE titles SET genres='not json' WHERE id='charlie'")
	for _, path := range []string{"/api/catalogue", "/api/catalogue/page", "/api/catalogue/facets", "/api/list"} {
		if status, body := f.send("GET", path, ownerToken, ""); status != 500 {
			t.Errorf("%s as the owner: %d %s", path, status, body)
		}
		if status, body := f.send("GET", path, memberToken, ""); status != 200 {
			t.Errorf("%s as the member, who cannot see the title: %d %s", path, status, body)
		}
	}
}

func TestLanternOrdersTitlesTiedOnYearAndNameByRowid(t *testing.T) {
	f := newFixture(t)
	for _, id := range []string{"tie-z", "tie-a", "tie-m"} {
		storetest.Exec(t, f.raw, "INSERT INTO titles (id, name, year, age_rating) VALUES (?, 'Same Name', 2020, 10)", id)
	}
	for _, query := range []string{"", "?sort=name", "?sort=oldest"} {
		page := decode[cataloguePage](t, f, "/api/catalogue/page"+query, ownerToken)
		if ids := pageIDs(page); !slices.Equal(ids, []string{"tie-z", "tie-a", "tie-m"}) {
			t.Errorf("%q: %v, want insertion (rowid) order", query, ids)
		}
	}
}

func TestCatalogueClaimsNodeTitleReadAliases(t *testing.T) {
	f := newFixture(t)
	storetest.Exec(t, f.raw, "INSERT INTO titles(id,name,kind,age_rating) VALUES ('fixture','Fixture','movie',7)")
	status, original := f.send("GET", "/api/titles/fixture", ownerToken, "")
	if status != 200 {
		t.Fatalf("canonical title read: %d %s", status, original)
	}
	for _, suffix := range []string{"extra", "presentation/extra", "presentation/seasons/1234"} {
		status, body := f.send("GET", "/api/titles/fixture/"+suffix, ownerToken, "")
		expect(t, status, body, 200, original)
	}
	for _, suffix := range []string{"presentation", "presentation/seasons/2"} {
		status, body := f.send("GET", "/api/titles/fixture/"+suffix, ownerToken, "")
		if status != 418 {
			t.Errorf("presentation route %s: got %d %s, want upstream", suffix, status, body)
		}
	}
}

func TestCatalogueOldestOrdersEqualYearsByNameBeforePaging(t *testing.T) {
	f := newFixture(t)
	storetest.Exec(t, f.raw, "INSERT INTO titles(id,name,kind,age_rating,year) VALUES ('eclair','Éclair','movie',7,2000),('zulu','Zulu','movie',7,2000),('earlier','Earlier','movie',7,1999)")
	for offset, want := range []string{"earlier", "eclair", "zulu"} {
		page := decode[cataloguePage](t, f, fmt.Sprintf("/api/catalogue/page?limit=1&sort=oldest&offset=%d", offset), ownerToken)
		if got := pageIDs(page); !slices.Equal(got, []string{want}) {
			t.Errorf("offset %d: got %v, want %s", offset, got, want)
		}
	}
}
