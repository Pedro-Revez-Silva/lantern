package routes

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"lantern/internal/store/storetest"
)

type jellyfinClientFixture struct {
	f              *compatFixture
	root           string
	user, other    string
	moviesLib      string
	safeMovie      string
	alphaDrama     string
	zetaDrama      string
	unrelated      string
	adultMovie     string
	outsideMovie   string
	unratedMovie   string
	safeShow       string
	zetaShow       string
	adultShow      string
	outsideShow    string
	safeEpisode    string
	zetaEpisode    string
	adultEpisode   string
	outsideEpisode string
}

func insertClientTitle(t *testing.T, f *compatFixture, id, name, kind string, age any, genres string, year int) {
	t.Helper()
	storetest.Exec(t, f.db, "INSERT INTO titles(id,name,kind,age_rating,genres,year,duration) VALUES (?,?,?,?,?,?,120)",
		id, name, kind, age, genres, year)
}

func newJellyfinClientFixture(t *testing.T) *jellyfinClientFixture {
	t.Helper()
	f, root := newScopedCompatMediaFixture(t)
	c := &jellyfinClientFixture{f: f, root: root}
	c.user = jellyfinTestAlias(t, f, "user", "viewer")
	c.other = strings.Repeat("f", 32)
	if c.other == c.user {
		c.other = strings.Repeat("e", 32)
	}
	c.moviesLib = jellyfinTestAlias(t, f, "library", "kids")
	storetest.Exec(t, f.db, "INSERT INTO profiles(id,account_id,name,avatar) VALUES ('other','home','Other','amber')")
	storetest.Exec(t, f.db, `INSERT INTO collections(id,profile_id,name,created_at,updated_at) VALUES
		('own','viewer','Own',1,1),('archived','viewer','Archived',1,1),('other','other','Other',1,1)`)
	storetest.Exec(t, f.db, "UPDATE collections SET archived_at=1 WHERE id='archived'")
	movie := func(id, name string, age any, genres string, year int, library string) string {
		insertClientTitle(t, f, id, name, "movie", age, genres, year)
		addCompatMediaFile(t, f, root, library, "file-"+id, id, nil)
		return jellyfinTestAlias(t, f, "movie", id)
	}
	c.safeMovie = movie("safe-movie", "Safe Movie", 10, `["Drama","Sci-Fi"]`, 2020, "kids")
	c.alphaDrama = movie("alpha-drama", "Alpha Drama", 10, `["Drama","Sci-Fi"]`, 2022, "kids")
	c.zetaDrama = movie("zeta-drama", "Zeta Drama", 10, `["Drama"]`, 2021, "kids")
	c.unrelated = movie("unrelated", "Unrelated Film", 10, `["Comedy"]`, 2018, "kids")
	c.adultMovie = movie("adult-movie", "Adult Film", 18, `["Horror","Drama"]`, 2019, "kids")
	c.outsideMovie = movie("outside-movie", "Outside Film", 10, `["Western","Drama"]`, 2017, "movies")
	c.unratedMovie = movie("unrated-movie", "Unrated Film", nil, `["Documentary"]`, 2016, "kids")
	insertClientTitle(t, f, "demo-movie", "Demo Film", "movie", 10, `["Animation"]`, 2023)
	storetest.Exec(t, f.db, `INSERT INTO files(id,title_id,episode_id,path,mime,duration,resolution,present,source,library_id)
		VALUES ('file-demo-movie','demo-movie',NULL,'/fixture/demo.mp4','video/mp4',90,'1080p',1,'demo','kids')`)
	series := func(id, name string, age any, genres string, year int, library string, episodeID, episodeName string) (string, string) {
		insertClientTitle(t, f, id, name, "series", age, genres, year)
		storetest.Exec(t, f.db, "INSERT INTO episodes VALUES (?,?,1,1,?)", episodeID, id, episodeName)
		addCompatMediaFile(t, f, root, library, "file-"+episodeID, id, episodeID)
		return jellyfinTestAlias(t, f, "series", id), jellyfinTestAlias(t, f, "episode", episodeID)
	}
	c.safeShow, c.safeEpisode = series("safe-show", "Safe Show", 10, `["Drama","Comedy"]`, 2021, "kids", "safe-ep1", "Pilot")
	storetest.Exec(t, f.db, "INSERT INTO episodes VALUES ('safe-ep2','safe-show',1,2,'Second')")
	addCompatMediaFile(t, f, root, "kids", "file-safe-ep2", "safe-show", "safe-ep2")
	c.zetaShow, c.zetaEpisode = series("zeta-show", "Zeta Show", 10, `["Comedy"]`, 2022, "kids", "zeta-ep1", "Zeta Pilot")
	c.adultShow, c.adultEpisode = series("adult-show", "Adult Show", 18, `["Horror"]`, 2019, "kids", "adult-ep1", "Adult Pilot")
	c.outsideShow, c.outsideEpisode = series("outside-show", "Outside Show", 10, `["Western"]`, 2018, "movies", "outside-ep1", "Outside Pilot")
	storetest.Exec(t, f.db, "CREATE TABLE jellyfin_migrations (id TEXT PRIMARY KEY)")
	storetest.Exec(t, f.db, "CREATE TABLE jellyfin_migration_title_facts (title_id TEXT PRIMARY KEY, server_id TEXT, item_id TEXT, facts TEXT, migration_id TEXT, at INTEGER)")
	storetest.Exec(t, f.db, "CREATE TABLE jellyfin_migration_episode_facts (episode_id TEXT PRIMARY KEY, facts TEXT)")
	storetest.Exec(t, f.db, "CREATE TABLE jellyfin_migration_episode_art (episode_id TEXT PRIMARY KEY, sha256 TEXT)")
	facts := func(title string, studios string) {
		storetest.Exec(t, f.db, `INSERT INTO jellyfin_migration_title_facts(title_id,facts) VALUES (?,?)`,
			title, `{"studios":`+studios+`}`)
	}
	storetest.Exec(t, f.db, `INSERT INTO title_metadata(title_id,provider_id,kind,details) VALUES ('safe-movie',901,'movie','{"certification":"PG"}')`)
	facts("safe-movie", `["Visible Studio","Drama Studio"]`)
	facts("safe-show", `["Show Studio"]`)
	facts("adult-movie", `["Hidden Studio"]`)
	facts("outside-movie", `["Outside Studio"]`)
	return c
}

func jellyfinClientPage(t *testing.T, f *compatFixture, path string, total int) []struct {
	ID, Name, Type string
} {
	t.Helper()
	response := f.send("GET", path, jellyfinTestToken, "")
	var page struct {
		Items []struct {
			ID, Name, Type string
		}
		TotalRecordCount int
		StartIndex       float64
	}
	if err := json.Unmarshal(response.Body.Bytes(), &page); err != nil || response.Code != 200 || page.TotalRecordCount != total {
		t.Fatalf("%s: got %d %s, want total %d", path, response.Code, response.Body.String(), total)
	}
	return page.Items
}

func TestJellyfinClientReadEndpointsProfileScope(t *testing.T) {
	c := newJellyfinClientFixture(t)
	f := c.f
	newPaths := []string{
		"/Search/Hints",
		"/Items/Counts",
		"/Items/Filters",
		"/Items/Filters2",
		"/Genres",
		"/Genres/Drama",
		"/Items/" + c.safeMovie + "/Similar",
		"/Items/" + c.safeMovie + "/ThemeMedia",
		"/Items/" + c.safeMovie + "/ThemeSongs",
		"/Items/" + c.safeMovie + "/ThemeVideos",
		"/Users/" + c.user + "/Items/" + c.safeMovie + "/Similar",
		"/Users/" + c.user + "/Items/" + c.safeMovie + "/ThemeMedia",
		"/Users/" + c.user + "/GroupingOptions",
		"/UserViews/GroupingOptions",
		"/Localization/Options",
		"/Localization/Countries",
		"/Localization/Cultures",
		"/Localization/ParentalRatings",
	}
	for _, path := range newPaths {
		for _, prefix := range []string{"", "/jellyfin"} {
			if got := f.send("GET", prefix+path, "", ""); got.Code != 401 {
				t.Fatalf("unauthenticated %s%s = %d %s", prefix, path, got.Code, got.Body.String())
			}
		}
		otherPath := path + "?userId=" + c.other
		if got := f.send("GET", otherPath, jellyfinTestToken, ""); got.Code != 403 {
			t.Fatalf("cross-user %s = %d %s", otherPath, got.Code, got.Body.String())
		}
	}
	for _, path := range []string{
		"/Users/" + c.other + "/Items/" + c.safeMovie + "/Similar",
		"/Users/" + c.other + "/Items/" + c.safeMovie + "/ThemeMedia",
		"/Users/" + c.other + "/GroupingOptions",
	} {
		if got := f.send("GET", path, jellyfinTestToken, ""); got.Code != 403 {
			t.Fatalf("cross-user %s = %d %s", path, got.Code, got.Body.String())
		}
	}
	if got := f.send("GET", "/Users/"+c.user+"/Items/"+c.safeMovie+"/Similar", jellyfinTestToken, ""); got.Code != 200 {
		t.Fatalf("self user similar = %d %s", got.Code, got.Body.String())
	}
	if got := f.send("GET", "/Search/Hints?userId="+c.user, jellyfinTestToken, ""); got.Code != 200 {
		t.Fatalf("self user search = %d %s", got.Code, got.Body.String())
	}
	for _, path := range []string{"/Items/Counts", "/Search/Hints", "/Items/Filters", "/Genres", "/Localization/Options", "/UserViews/GroupingOptions"} {
		if got := f.send("GET", "/jellyfin"+path, jellyfinTestToken, ""); got.Code != 200 {
			t.Fatalf("base path %s = %d %s", path, got.Code, got.Body.String())
		}
	}
	counts := f.send("GET", "/Items/Counts", jellyfinTestToken, "")
	var countBody struct {
		MovieCount, SeriesCount, EpisodeCount, BoxSetCount, ItemCount int
		ArtistCount, ProgramCount, TrailerCount, SongCount            int
		AlbumCount, MusicVideoCount, BookCount                        int
	}
	if err := json.Unmarshal(counts.Body.Bytes(), &countBody); err != nil || counts.Code != 200 {
		t.Fatalf("counts: %d %s (%v)", counts.Code, counts.Body.String(), err)
	}
	if countBody.MovieCount != 4 || countBody.SeriesCount != 2 || countBody.EpisodeCount != 3 ||
		countBody.BoxSetCount != 1 || countBody.ItemCount != 10 || countBody.ArtistCount != 0 ||
		countBody.ProgramCount != 0 || countBody.TrailerCount != 0 || countBody.SongCount != 0 ||
		countBody.AlbumCount != 0 || countBody.MusicVideoCount != 0 || countBody.BookCount != 0 {
		t.Fatalf("unexpected counts: %+v", countBody)
	}
	search := f.send("GET", "/Search/Hints?Limit=50", jellyfinTestToken, "")
	var searchBody struct {
		SearchHints []struct {
			ItemID, ID, Name, Type, MediaType string
			Series, SeriesID                  string
			ProductionYear                    int
			RunTimeTicks                      float64
			ParentIndexNumber, IndexNumber    int
			PrimaryImageTag, BackdropImageTag string
			Artists                           []string
		}
		TotalRecordCount int
	}
	if err := json.Unmarshal(search.Body.Bytes(), &searchBody); err != nil || search.Code != 200 || searchBody.TotalRecordCount != 9 {
		t.Fatalf("search hints: %d %s (%v)", search.Code, search.Body.String(), err)
	}
	names := []string{}
	for _, hint := range searchBody.SearchHints {
		names = append(names, hint.Name)
		if hint.ItemID != hint.ID || hint.MediaType != "Video" || hint.Artists == nil || len(hint.Artists) != 0 {
			t.Fatalf("bad hint identity: %+v", hint)
		}
		if hint.Name == "Pilot" {
			if hint.Type != "Episode" || hint.Series != "Safe Show" || hint.SeriesID != c.safeShow ||
				hint.ParentIndexNumber != 1 || hint.IndexNumber != 1 || hint.RunTimeTicks == 0 {
				t.Fatalf("bad episode hint: %+v", hint)
			}
		}
	}
	wantNames := []string{"Alpha Drama", "Pilot", "Safe Movie", "Safe Show", "Second", "Unrelated Film", "Zeta Drama", "Zeta Pilot", "Zeta Show"}
	if !slices.Equal(names, wantNames) {
		t.Fatalf("search hint order = %v, want %v", names, wantNames)
	}
	searched := f.send("GET", "/Search/Hints?SearchTerm=Pilot", jellyfinTestToken, "")
	if err := json.Unmarshal(searched.Body.Bytes(), &searchBody); err != nil || searched.Code != 200 || searchBody.TotalRecordCount != 2 {
		t.Fatalf("searched hints: %d %s", searched.Code, searched.Body.String())
	}
	for _, path := range []string{"/Search/Hints?MediaTypes=Audio", "/Search/Hints?MediaTypes=Book"} {
		got := f.send("GET", path, jellyfinTestToken, "")
		if err := json.Unmarshal(got.Body.Bytes(), &searchBody); err != nil || got.Code != 200 || searchBody.TotalRecordCount != 0 || len(searchBody.SearchHints) != 0 {
			t.Fatalf("%s: %d %s", path, got.Code, got.Body.String())
		}
	}
	zeroHints := f.send("GET", "/Search/Hints?Limit=0", jellyfinTestToken, "")
	if err := json.Unmarshal(zeroHints.Body.Bytes(), &searchBody); err != nil || zeroHints.Code != 200 || searchBody.TotalRecordCount != 9 || len(searchBody.SearchHints) != 0 {
		t.Fatalf("zero limit hints: %d %s", zeroHints.Code, zeroHints.Body.String())
	}
	if got := f.send("GET", "/Search/Hints?Limit=1000", jellyfinTestToken, ""); got.Code != 200 {
		t.Fatalf("max limit hints: %d %s", got.Code, got.Body.String())
	}
	if got := f.send("GET", "/Search/Hints?Limit=-1", jellyfinTestToken, ""); got.Code != 400 {
		t.Fatalf("negative limit hints: %d %s", got.Code, got.Body.String())
	}
	pagedHints := f.send("GET", "/Search/Hints?Limit=2&StartIndex=1", jellyfinTestToken, "")
	if err := json.Unmarshal(pagedHints.Body.Bytes(), &searchBody); err != nil || pagedHints.Code != 200 ||
		searchBody.TotalRecordCount != 9 || len(searchBody.SearchHints) != 2 ||
		searchBody.SearchHints[0].Name != "Pilot" || searchBody.SearchHints[1].Name != "Safe Movie" {
		t.Fatalf("paged hints: %d %s", pagedHints.Code, pagedHints.Body.String())
	}
	negativeStart := f.send("GET", "/Search/Hints?Limit=1&StartIndex=-5", jellyfinTestToken, "")
	if err := json.Unmarshal(negativeStart.Body.Bytes(), &searchBody); err != nil || negativeStart.Code != 200 ||
		len(searchBody.SearchHints) != 1 || searchBody.SearchHints[0].Name != "Alpha Drama" {
		t.Fatalf("negative start hints: %d %s", negativeStart.Code, negativeStart.Body.String())
	}
	filters := f.send("GET", "/Items/Filters", jellyfinTestToken, "")
	var filterBody struct {
		Genres          []string
		Tags            []string
		OfficialRatings []string
		Years           []int
	}
	if err := json.Unmarshal(filters.Body.Bytes(), &filterBody); err != nil || filters.Code != 200 {
		t.Fatalf("filters: %d %s (%v)", filters.Code, filters.Body.String(), err)
	}
	if !slices.Equal(filterBody.Genres, []string{"Comedy", "Drama", "Sci-Fi"}) || len(filterBody.Tags) != 0 ||
		!slices.Equal(filterBody.OfficialRatings, []string{"10", "PG"}) || !slices.Equal(filterBody.Years, []int{2018, 2020, 2021, 2022}) {
		t.Fatalf("unexpected filters: %+v", filterBody)
	}
	filters2 := f.send("GET", "/Items/Filters2", jellyfinTestToken, "")
	var filter2Body struct {
		Genres          []struct{ Name, ID string }
		Studios         []struct{ Name, ID string }
		Tags            []string
		OfficialRatings []string
	}
	if err := json.Unmarshal(filters2.Body.Bytes(), &filter2Body); err != nil || filters2.Code != 200 {
		t.Fatalf("filters2: %d %s (%v)", filters2.Code, filters2.Body.String(), err)
	}
	genreNames, studioNames := []string{}, []string{}
	for _, genre := range filter2Body.Genres {
		genreNames = append(genreNames, genre.Name)
		if len(genre.ID) != 32 {
			t.Fatalf("genre id = %q", genre.ID)
		}
	}
	for _, studio := range filter2Body.Studios {
		studioNames = append(studioNames, studio.Name)
		if len(studio.ID) != 32 {
			t.Fatalf("studio id = %q", studio.ID)
		}
	}
	if !slices.Equal(genreNames, []string{"Comedy", "Drama", "Sci-Fi"}) ||
		!slices.Equal(studioNames, []string{"Drama Studio", "Show Studio", "Visible Studio"}) ||
		len(filter2Body.Tags) != 0 || !slices.Equal(filter2Body.OfficialRatings, []string{"10", "PG"}) {
		t.Fatalf("unexpected filters2: %+v", filter2Body)
	}
	genrePage := f.send("GET", "/Genres", jellyfinTestToken, "")
	var genreBody struct {
		Items []struct {
			Name, ServerID, ID, Type string
			ChannelID                any
		}
		TotalRecordCount int
		StartIndex       int
	}
	if err := json.Unmarshal(genrePage.Body.Bytes(), &genreBody); err != nil || genrePage.Code != 200 ||
		genreBody.TotalRecordCount != 3 || genreBody.StartIndex != 0 || len(genreBody.Items) != 3 {
		t.Fatalf("genres: %d %s (%v)", genrePage.Code, genrePage.Body.String(), err)
	}
	if genreBody.Items[0].Name != "Comedy" || genreBody.Items[1].Name != "Drama" ||
		genreBody.Items[2].Name != "Sci-Fi" || genreBody.Items[1].ID != filter2Body.Genres[1].ID ||
		genreBody.Items[1].Type != "Genre" || genreBody.Items[1].ServerID != jellyfinTestServer ||
		genreBody.Items[1].ChannelID != nil {
		t.Fatalf("unexpected genres: %+v", genreBody.Items)
	}
	genreIDs := map[string]string{}
	for _, item := range genreBody.Items {
		genreIDs[item.Name] = item.ID
	}
	pagedGenres := f.send("GET", "/Genres?Limit=1&StartIndex=1", jellyfinTestToken, "")
	if err := json.Unmarshal(pagedGenres.Body.Bytes(), &genreBody); err != nil || pagedGenres.Code != 200 ||
		genreBody.TotalRecordCount != 3 || genreBody.StartIndex != 1 || len(genreBody.Items) != 1 || genreBody.Items[0].Name != "Drama" {
		t.Fatalf("paged genres: %d %s", pagedGenres.Code, pagedGenres.Body.String())
	}
	descGenres := f.send("GET", "/Genres?SortOrder=Descending", jellyfinTestToken, "")
	if err := json.Unmarshal(descGenres.Body.Bytes(), &genreBody); err != nil || descGenres.Code != 200 ||
		len(genreBody.Items) != 3 || genreBody.Items[0].Name != "Sci-Fi" {
		t.Fatalf("descending genres: %d %s", descGenres.Code, descGenres.Body.String())
	}
	searchedGenres := f.send("GET", "/Genres?SearchTerm=dr&IncludeItemTypes=Series", jellyfinTestToken, "")
	if err := json.Unmarshal(searchedGenres.Body.Bytes(), &genreBody); err != nil || searchedGenres.Code != 200 ||
		len(genreBody.Items) != 1 || genreBody.Items[0].Name != "Drama" {
		t.Fatalf("searched genres: %d %s", searchedGenres.Code, searchedGenres.Body.String())
	}
	genreDetail := f.send("GET", "/Genres/dRaMa", jellyfinTestToken, "")
	var oneGenre struct {
		Name, ServerID, ID, Type string
		ChannelID                any
	}
	if err := json.Unmarshal(genreDetail.Body.Bytes(), &oneGenre); err != nil || genreDetail.Code != 200 ||
		oneGenre.Name != "Drama" || oneGenre.ID != filter2Body.Genres[1].ID || oneGenre.Type != "Genre" {
		t.Fatalf("genre detail: %d %s", genreDetail.Code, genreDetail.Body.String())
	}
	for _, path := range []string{"/Genres/Horror", "/Genres/Western", "/Genres/Documentary", "/Genres/Nope"} {
		if got := f.send("GET", path, jellyfinTestToken, ""); got.Code != 404 {
			t.Fatalf("%s = %d %s", path, got.Code, got.Body.String())
		}
	}
	comedyMovies := jellyfinClientPage(t, f, "/Items?Recursive=true&IncludeItemTypes=Movie&GenreIds="+genreIDs["Comedy"], 1)
	if len(comedyMovies) != 1 || comedyMovies[0].Name != "Unrelated Film" {
		t.Fatalf("genre id movie filter = %+v", comedyMovies)
	}
	dramaMovies := jellyfinClientPage(t, f, "/Items?Recursive=true&IncludeItemTypes=Movie&GenreIds="+genreIDs["Drama"], 3)
	if len(dramaMovies) != 3 || dramaMovies[0].Name != "Alpha Drama" || dramaMovies[1].Name != "Safe Movie" || dramaMovies[2].Name != "Zeta Drama" {
		t.Fatalf("drama genre filter = %+v", dramaMovies)
	}
	unrecursedGenre := jellyfinClientPage(t, f, "/Items?GenreIds="+genreIDs["Comedy"], 3)
	if len(unrecursedGenre) != 3 || unrecursedGenre[0].Name != "Safe Show" || unrecursedGenre[1].Name != "Unrelated Film" || unrecursedGenre[2].Name != "Zeta Show" {
		t.Fatalf("unrecursed genre filter = %+v", unrecursedGenre)
	}
	if got := jellyfinClientPage(t, f, "/Items?Recursive=true&GenreIds="+strings.Repeat("f", 32), 0); len(got) != 0 {
		t.Fatalf("unknown genre filter = %+v", got)
	}
	studios := map[string]string{}
	for _, studio := range filter2Body.Studios {
		studios[studio.Name] = studio.ID
	}
	visibleStudio := jellyfinClientPage(t, f, "/Items?Recursive=true&StudioIds="+studios["Visible Studio"], 1)
	if len(visibleStudio) != 1 || visibleStudio[0].Name != "Safe Movie" {
		t.Fatalf("visible studio filter = %+v", visibleStudio)
	}
	showStudio := jellyfinClientPage(t, f, "/Items?Recursive=true&StudioIds="+studios["Show Studio"], 1)
	if len(showStudio) != 1 || showStudio[0].Name != "Safe Show" {
		t.Fatalf("show studio filter = %+v", showStudio)
	}
	if got := jellyfinClientPage(t, f, "/Items?Recursive=true&StudioIds="+strings.Repeat("f", 32), 0); len(got) != 0 {
		t.Fatalf("unknown studio filter = %+v", got)
	}
	ratedPG := jellyfinClientPage(t, f, "/Items?Recursive=true&IncludeItemTypes=Movie&OfficialRatings=PG", 1)
	if len(ratedPG) != 1 || ratedPG[0].Name != "Safe Movie" {
		t.Fatalf("PG rating filter = %+v", ratedPG)
	}
	rated10 := jellyfinClientPage(t, f, "/Items?Recursive=true&IncludeItemTypes=Movie&OfficialRatings=10", 3)
	if len(rated10) != 3 || rated10[0].Name != "Alpha Drama" || rated10[1].Name != "Unrelated Film" || rated10[2].Name != "Zeta Drama" {
		t.Fatalf("rating filter = %+v", rated10)
	}
	if got := jellyfinClientPage(t, f, "/Items?Recursive=true&OfficialRatings=Unrated", 0); len(got) != 0 {
		t.Fatalf("unknown rating filter = %+v", got)
	}
	for _, id := range []string{genreIDs["Drama"]} {
		got := f.send("GET", "/Items/"+id, jellyfinTestToken, "")
		var detailGenre struct {
			Name, ServerID, ID, Type string
			ChannelID                any
		}
		if err := json.Unmarshal(got.Body.Bytes(), &detailGenre); err != nil || got.Code != 200 ||
			detailGenre.Name != "Drama" || detailGenre.ID != id || detailGenre.Type != "Genre" ||
			detailGenre.ServerID != jellyfinTestServer || detailGenre.ChannelID != nil {
			t.Fatalf("genre item detail: %d %s", got.Code, got.Body.String())
		}
		if got := f.send("GET", "/Users/"+c.user+"/Items/"+id, jellyfinTestToken, ""); got.Code != 200 {
			t.Fatalf("user genre item detail: %d %s", got.Code, got.Body.String())
		}
	}
	horrorID := jellyfinTestAlias(t, f, "genre", "Horror")
	for _, path := range []string{"/Items/" + horrorID, "/Users/" + c.user + "/Items/" + horrorID, "/Items/" + strings.Repeat("9", 32)} {
		if got := f.send("GET", path, jellyfinTestToken, ""); got.Code != 404 {
			t.Fatalf("%s = %d %s", path, got.Code, got.Body.String())
		}
	}
	similar := jellyfinClientPage(t, f, "/Items/"+c.safeMovie+"/Similar", 2)
	if len(similar) != 2 || similar[0].Name != "Alpha Drama" || similar[1].Name != "Zeta Drama" {
		t.Fatalf("similar = %+v", similar)
	}
	if got := jellyfinClientPage(t, f, "/Items/"+c.safeMovie+"/Similar?Limit=1", 2); len(got) != 1 || got[0].Name != "Alpha Drama" {
		t.Fatalf("limited similar = %+v", got)
	}
	if got := jellyfinClientPage(t, f, "/Items/"+c.safeMovie+"/Similar?Limit=1&StartIndex=1", 2); len(got) != 1 || got[0].Name != "Zeta Drama" {
		t.Fatalf("offset similar = %+v", got)
	}
	if got := jellyfinClientPage(t, f, "/Items/"+c.safeShow+"/Similar", 1); len(got) != 1 || got[0].Name != "Zeta Show" {
		t.Fatalf("series similar = %+v", got)
	}
	for _, id := range []string{c.adultMovie, c.outsideMovie, c.unratedMovie, c.adultShow, c.outsideShow, strings.Repeat("9", 32)} {
		for _, suffix := range []string{"/Similar", "/ThemeMedia", "/ThemeSongs", "/ThemeVideos"} {
			path := "/Items/" + id + suffix
			if got := f.send("GET", path, jellyfinTestToken, ""); got.Code != 404 {
				t.Fatalf("%s = %d %s", path, got.Code, got.Body.String())
			}
		}
	}
	theme := f.send("GET", "/Items/"+c.safeMovie+"/ThemeMedia", jellyfinTestToken, "")
	var themeBody struct {
		ThemeVideosResult, ThemeSongsResult, SoundtrackSongsResult struct {
			Items            []any
			TotalRecordCount int
			StartIndex       int
			OwnerID          string
		}
	}
	if err := json.Unmarshal(theme.Body.Bytes(), &themeBody); err != nil || theme.Code != 200 ||
		themeBody.ThemeVideosResult.OwnerID != c.user || themeBody.ThemeSongsResult.OwnerID != c.user ||
		themeBody.SoundtrackSongsResult.OwnerID != c.user || len(themeBody.ThemeVideosResult.Items) != 0 {
		t.Fatalf("theme media: %d %s (%v)", theme.Code, theme.Body.String(), err)
	}
	for _, suffix := range []string{"/ThemeSongs", "/ThemeVideos"} {
		got := f.send("GET", "/Items/"+c.safeShow+suffix, jellyfinTestToken, "")
		var one struct {
			Items            []any
			TotalRecordCount int
			StartIndex       int
			OwnerID          string
		}
		if err := json.Unmarshal(got.Body.Bytes(), &one); err != nil || got.Code != 200 ||
			one.OwnerID != c.user || one.TotalRecordCount != 0 || len(one.Items) != 0 {
			t.Fatalf("%s: %d %s", suffix, got.Code, got.Body.String())
		}
	}
	for _, path := range []string{"/Users/" + c.user + "/GroupingOptions", "/UserViews/GroupingOptions"} {
		got := f.send("GET", path, jellyfinTestToken, "")
		var list []any
		if err := json.Unmarshal(got.Body.Bytes(), &list); err != nil || got.Code != 200 || len(list) != 0 || strings.TrimSpace(got.Body.String()) != "[]" {
			t.Fatalf("%s = %d %s", path, got.Code, got.Body.String())
		}
	}
	localizationShapes := map[string]string{
		"Options":         `"Value":"en-US"`,
		"Countries":       `"TwoLetterISORegionName":"US"`,
		"Cultures":        `"TwoLetterISOLanguageName":"pt"`,
		"ParentalRatings": `"Name":"PG-13"`,
	}
	for key, want := range localizationShapes {
		got := f.send("GET", "/Localization/"+key, jellyfinTestToken, "")
		var list []any
		if err := json.Unmarshal(got.Body.Bytes(), &list); err != nil || got.Code != 200 || len(list) == 0 || !strings.Contains(got.Body.String(), want) {
			t.Fatalf("localization %s = %d %s", key, got.Code, got.Body.String())
		}
	}
	culturesResponse := f.send("GET", "/Localization/Cultures", jellyfinTestToken, "")
	var culturesBody []struct {
		Name                        string
		ThreeLetterISOLanguageNames []string
	}
	if err := json.Unmarshal(culturesResponse.Body.Bytes(), &culturesBody); err != nil || culturesResponse.Code != 200 {
		t.Fatalf("cultures: %d %s (%v)", culturesResponse.Code, culturesResponse.Body.String(), err)
	}
	cultureNames := map[string][]string{}
	for _, culture := range culturesBody {
		cultureNames[culture.Name] = culture.ThreeLetterISOLanguageNames
	}
	if !slices.Equal(cultureNames["en-US"], []string{"eng"}) || !slices.Equal(cultureNames["pt-PT"], []string{"por"}) {
		t.Fatalf("unexpected culture language names: %+v", culturesBody)
	}
	for _, request := range []struct{ method, path string }{
		{"GET", "/LiveTv/Channels"},
		{"GET", "/Plugins"},
		{"POST", "/Library/Refresh"},
		{"GET", "/Library/VirtualFolders"},
		{"DELETE", "/Items/" + c.safeMovie},
		{"POST", "/Users/New"},
		{"GET", "/System/Configuration"},
		{"POST", "/Playlists"},
		{"GET", "/Persons"},
		{"GET", "/Studios"},
	} {
		if got := f.send(request.method, "/jellyfin"+request.path, jellyfinTestToken, ""); got.Code != 501 {
			t.Fatalf("refused %s %s = %d %s", request.method, request.path, got.Code, got.Body.String())
		}
	}
}

func TestJellyfinClientEndpointsKeepPrivateContentBusyOnUnproven(t *testing.T) {
	f := newCompatFixture(t)
	storetest.Exec(t, f.db, "DELETE FROM settings WHERE key='jellyfin-compat:signing-key'")
	storetest.Exec(t, f.db, "CREATE TABLE title_artwork (title_id TEXT, slot TEXT, sha256 TEXT)")
	sha := strings.Repeat("a", 64)
	storetest.Exec(t, f.db, "INSERT INTO title_artwork VALUES ('film','poster',?)", sha)
	storetest.Exec(t, f.db, `INSERT INTO titles(id,name,kind,age_rating,poster) VALUES ('film','Film','movie',7,?)`,
		"/api/artwork/film/poster/"+sha[:32])
	storetest.Exec(t, f.db, `INSERT INTO files(id,title_id,path,mime,duration,resolution,present,source,library_id)
		VALUES ('file-film','film','/fixture/film.mp4','video/mp4',90,'1080p',1,'library','kids')`)
	if got := f.send("GET", "/Search/Hints", jellyfinTestToken, ""); got.Code != 503 {
		t.Fatalf("private search hints unproven = %d %s", got.Code, got.Body.String())
	}
}

func TestJellyfinSearchHintsPageBeforeAliases(t *testing.T) {
	f := newCompatFixture(t)
	for _, id := range []string{"a-film", "b-film", "c-film"} {
		storetest.Exec(t, f.db, "INSERT INTO titles(id,name,kind,age_rating) VALUES (?,?,'movie',7)", id, strings.ToUpper(id[:1])+" Film")
		storetest.Exec(t, f.db, `INSERT INTO files(id,title_id,path,mime,duration,resolution,present,source,library_id)
			VALUES (?,?,?,'video/mp4',90,'1080p',1,'library','kids')`, "file-"+id, id, "/fixture/"+id+".mp4")
	}
	response := f.send("GET", "/Search/Hints?Limit=1", jellyfinTestToken, "")
	var body struct {
		SearchHints      []struct{ Name string }
		TotalRecordCount int
	}
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil || response.Code != 200 ||
		body.TotalRecordCount != 3 || len(body.SearchHints) != 1 || body.SearchHints[0].Name != "A Film" {
		t.Fatalf("paged hints: %d %s", response.Code, response.Body.String())
	}
	countAliases := func() int {
		var count int
		if err := f.db.QueryRow("SELECT COUNT(*) FROM jellyfin_compat_aliases WHERE kind='movie'").Scan(&count); err != nil {
			t.Fatal(err)
		}
		return count
	}
	if countAliases() != 1 {
		t.Fatalf("aliases after limited hints = %d, want 1", countAliases())
	}
	zero := f.send("GET", "/Search/Hints?Limit=0", jellyfinTestToken, "")
	if err := json.Unmarshal(zero.Body.Bytes(), &body); err != nil || zero.Code != 200 || len(body.SearchHints) != 0 {
		t.Fatalf("zero paged hints: %d %s", zero.Code, zero.Body.String())
	}
	if countAliases() != 1 {
		t.Fatalf("aliases after zero hints = %d, want 1", countAliases())
	}
}

func TestJellyfinSearchHintsIncludeSignedArtworkTags(t *testing.T) {
	f, root := newScopedCompatMediaFixture(t)
	shaPoster, shaBackdrop := strings.Repeat("a", 64), strings.Repeat("b", 64)
	storetest.Exec(t, f.db, "INSERT INTO settings (key,value) VALUES ('jellyfin-compat:signing-key','fixture-signing-key')")
	storetest.Exec(t, f.db, "CREATE TABLE title_artwork (title_id TEXT, slot TEXT, sha256 TEXT)")
	storetest.Exec(t, f.db, "INSERT INTO title_artwork VALUES ('film','poster',?),('film','backdrop',?)", shaPoster, shaBackdrop)
	storetest.Exec(t, f.db, `INSERT INTO titles(id,name,kind,age_rating,year,duration,poster,backdrop) VALUES
		('film','Film','movie',10,2020,90,?,?)`,
		"/api/artwork/film/poster/"+shaPoster[:32], "/api/artwork/film/backdrop/"+shaBackdrop[:32])
	addCompatMediaFile(t, f, root, "kids", "file-film", "film", nil)
	response := f.send("GET", "/Search/Hints?SearchTerm=Film", jellyfinTestToken, "")
	var body struct {
		SearchHints []struct {
			Name, PrimaryImageTag, BackdropImageTag string
		}
		TotalRecordCount int
	}
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil || response.Code != 200 || body.TotalRecordCount != 1 {
		t.Fatalf("artwork hints: %d %s (%v)", response.Code, response.Body.String(), err)
	}
	hint := body.SearchHints[0]
	if hint.Name != "Film" || len(hint.PrimaryImageTag) != 56 || len(hint.BackdropImageTag) != 56 || hint.PrimaryImageTag == hint.BackdropImageTag {
		t.Fatalf("unexpected artwork hint: %+v", hint)
	}
	if !strings.HasPrefix(hint.PrimaryImageTag, jellyfinTestKey[:32]) {
		t.Fatalf("unexpected tag prefix: %s", hint.PrimaryImageTag)
	}
}
