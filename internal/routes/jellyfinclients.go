package routes

import (
	"math"
	"regexp"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsunicode"
	"lantern/internal/media"
	"lantern/internal/nameorder"
)

var (
	jellyfinSearchHints      = regexp.MustCompile(`^search/hints$`)
	jellyfinItemCounts       = regexp.MustCompile(`^items/counts$`)
	jellyfinItemFilters      = regexp.MustCompile(`^items/filters2?$`)
	jellyfinGenreList        = regexp.MustCompile(`^genres$`)
	jellyfinClientSimilar    = regexp.MustCompile(`^(?:users/[^/]+/)?items/[^/]+/similar$`)
	jellyfinClientTheme      = regexp.MustCompile(`^(?:users/[^/]+/)?items/[^/]+/theme(media|songs|videos)$`)
	jellyfinGroupingOptions  = regexp.MustCompile(`^(?:userviews|users/[^/]+)/groupingoptions$`)
	jellyfinLocalizationPath = regexp.MustCompile(`^localization/(options|countries|cultures|parentalratings)$`)
)

func (c *jellyfinCall) hasClientCatalogueRead() bool {
	return jellyfinSearchHints.MatchString(c.path) || jellyfinItemCounts.MatchString(c.path) ||
		jellyfinItemFilters.MatchString(c.path) || jellyfinGenreList.MatchString(c.path) ||
		jellyfinGenreDetailPath(c) || jellyfinClientSimilar.MatchString(c.path) ||
		jellyfinClientTheme.MatchString(c.path)
}

func jellyfinGenreDetailPath(c *jellyfinCall) bool {
	return len(c.parts) == 2 && strings.EqualFold(c.parts[0], "genres")
}

func (c *jellyfinCall) hasClientRead() bool {
	return c.hasClientCatalogueRead() || jellyfinGroupingOptions.MatchString(c.path) ||
		jellyfinLocalizationPath.MatchString(c.path)
}

func jellyfinOwnedSources(s *api.Scope) string {
	sources := "'library','download'"
	if s.DemoFlag() == 1 {
		sources += ",'demo'"
	}
	return sources
}

func jellyfinVisibleTitleClause(s *api.Scope, kinds []string, library string) (string, []any, error) {
	if len(kinds) == 0 {
		return "0", nil, nil
	}
	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(kinds)), ",")
	args := make([]any, 0, len(kinds)+6)
	for _, kind := range kinds {
		args = append(args, kind)
	}
	args = append(args, s.Profile.AgeLimit, s.Profile.AgeLimit)
	scope, scopeArgs, err := s.TitleScopeSQL("t")
	if err != nil {
		return "", nil, err
	}
	args = append(args, scopeArgs...)
	fileScope, fileArgs, err := jellyfinFileScope(s)
	if err != nil {
		return "", nil, err
	}
	owned := "EXISTS (SELECT 1 FROM files f WHERE f.title_id=t.id AND f.present=1 AND f.source IN (" + jellyfinOwnedSources(s) + ")"
	if library != "" {
		owned += " AND f.library_id=?"
		args = append(args, library)
	}
	owned += " AND " + fileScope + ")"
	args = append(args, fileArgs...)
	return "t.kind IN (" + placeholders + ") AND " + ageClause + " AND " + scope + " AND " + owned, args, nil
}

func (c *jellyfinCall) filterTitleRows(s *api.Scope, q jellyfinQuery) ([]media.Row, error) {
	kinds := jellyfinTitleKinds(q)
	if len(kinds) == 0 {
		return nil, nil
	}
	parent, err := c.optionalFilterParent(s, q)
	if err != nil {
		return nil, err
	}
	library := ""
	if parent.kind == "library" {
		library = parent.native
	}
	clause, args, err := jellyfinVisibleTitleClause(s, kinds, library)
	if err != nil {
		return nil, err
	}
	switch parent.kind {
	case "series":
		clause += " AND t.id=?"
		args = append(args, parent.native)
	case "season":
		titleID, _, err := jellyfinParseSeason(parent.native)
		if err != nil {
			return nil, err
		}
		clause += " AND t.id=?"
		args = append(args, titleID)
	}
	return scanAll(s, jellyfinTitleSelect+" WHERE "+clause, args...)
}

func (c *jellyfinCall) optionalFilterParent(s *api.Scope, q jellyfinQuery) (jellyfinRef, error) {
	parentID := q.text("parentId")
	if parentID == "" {
		return jellyfinRef{}, nil
	}
	return c.requireRef(s, parentID, "library", "series", "season")
}

func jellyfinRowGenres(row media.Row) ([]string, error) {
	parsed, err := api.ParseColumn(jellyfinFalsyDefault(row["genres"].JS(), "[]"))
	if err != nil {
		return nil, err
	}
	list, ok := parsed.([]any)
	if !ok {
		return nil, nil
	}
	out := make([]string, 0, len(list))
	for _, value := range list {
		if name, ok := value.(string); ok && name != "" {
			out = append(out, name)
		}
	}
	return out, nil
}

func jellyfinOfficialRating(row media.Row) string {
	if details := jellyfinObject(rowText(row, "tmdb_details")); details != nil {
		certification, _ := details.Get("certification")
		if text, ok := certification.(string); ok && text != "" {
			return jellyfinClip(text, 20)
		}
	}
	if rating := row["age_rating"]; !rating.IsNull() {
		return api.JSString(rating.JS())
	}
	return ""
}

func jellyfinSortedNames(values map[string]bool) []string {
	out := make([]string, 0, len(values))
	for value := range values {
		out = append(out, value)
	}
	slices.SortFunc(out, nameorder.CompareNames)
	return out
}

func jellyfinSortedYears(values map[int64]bool) []any {
	years := make([]int64, 0, len(values))
	for year := range values {
		years = append(years, year)
	}
	slices.Sort(years)
	out := make([]any, len(years))
	for i, year := range years {
		out[i] = year
	}
	return out
}

func jellyfinEscapeTerm(term string) string {
	return strings.NewReplacer("\\", "\\\\", "%", "\\%", "_", "\\_").Replace(jellyfinClip(term, 100))
}

type jellyfinClientHint struct {
	name, native, kind string
	row                media.Row
}

func (h jellyfinRoutes) searchHints(c *jellyfinCall, s *api.Scope) (jellyfinResponse, error) {
	q := c.query
	if q.onlyOtherMediaTypes() {
		return jellyfinJSON(jellyfinRow{"SearchHints": []any{}, "TotalRecordCount": 0}), nil
	}
	start, err := q.number("startIndex", 0)
	if err != nil {
		return jellyfinResponse{}, err
	}
	limitValue, err := q.number("limit", 50)
	if err != nil {
		return jellyfinResponse{}, err
	}
	if q.text("limit") != "" && (limitValue < 0 || limitValue > 1000) {
		return jellyfinResponse{}, api.Fail(400, "Limit must be between 0 and 1000.")
	}
	start = max(0, min(start, 1000000))
	limit := int(limitValue)
	includes, excludes := q.lowerList("includeItemTypes"), q.lowerList("excludeItemTypes")
	wanted := []string{}
	for _, kind := range []string{"movie", "series", "episode"} {
		if len(includes) > 0 && !slices.Contains(includes, kind) {
			continue
		}
		if slices.Contains(excludes, kind) {
			continue
		}
		wanted = append(wanted, kind)
	}
	parent := jellyfinRef{}
	if parentID := q.text("parentId"); parentID != "" {
		parent, err = c.requireRef(s, parentID, "library", "series", "season")
		if err != nil {
			return jellyfinResponse{}, err
		}
	}
	titleKinds := []string{}
	for _, kind := range wanted {
		if kind == "movie" || kind == "series" {
			titleKinds = append(titleKinds, kind)
		}
	}
	term := q.text("searchTerm")
	escaped := jellyfinEscapeTerm(term)
	candidates := []jellyfinClientHint{}
	if len(titleKinds) > 0 && parent.kind != "season" {
		library := ""
		if parent.kind == "library" {
			library = parent.native
		}
		clause, args, err := jellyfinVisibleTitleClause(s, titleKinds, library)
		if err != nil {
			return jellyfinResponse{}, err
		}
		if parent.kind == "series" {
			clause += " AND t.id=?"
			args = append(args, parent.native)
		}
		if term != "" {
			clause += " AND t.name LIKE ? ESCAPE '\\'"
			args = append(args, "%"+escaped+"%")
		}
		rows, err := scanAll(s, jellyfinTitleSelect+" WHERE "+clause, args...)
		if err != nil {
			return jellyfinResponse{}, err
		}
		for _, row := range rows {
			candidates = append(candidates, jellyfinClientHint{
				name: api.JSString(row["name"].JS()), native: rowText(row, "id"),
				kind: rowText(row, "kind"), row: row,
			})
		}
	}
	if slices.Contains(wanted, "episode") {
		fileScope, fileArgs, err := jellyfinFileScope(s)
		if err != nil {
			return jellyfinResponse{}, err
		}
		onArgs := []any{}
		joinFiles := "f.episode_id=e.id AND f.present=1 AND f.source IN (" + jellyfinOwnedSources(s) + ")"
		if parent.kind == "library" {
			joinFiles += " AND f.library_id=?"
			onArgs = append(onArgs, parent.native)
		}
		joinFiles += " AND " + fileScope
		onArgs = append(onArgs, fileArgs...)
		scope, scopeArgs, err := s.TitleScopeSQL("t")
		if err != nil {
			return jellyfinResponse{}, err
		}
		query := `SELECT e.id,e.title_id,e.season,e.number,e.name,t.name series_name,t.year,MAX(f.duration) duration
			FROM episodes e JOIN titles t ON t.id=e.title_id JOIN files f ON ` + joinFiles + `
			WHERE t.kind='series' AND ` + ageClause + ` AND ` + scope
		args := append([]any{}, onArgs...)
		args = append(args, s.Profile.AgeLimit, s.Profile.AgeLimit)
		args = append(args, scopeArgs...)
		if term != "" {
			query += " AND e.name LIKE ? ESCAPE '\\'"
			args = append(args, "%"+escaped+"%")
		}
		switch parent.kind {
		case "series":
			query += " AND e.title_id=?"
			args = append(args, parent.native)
		case "season":
			titleID, season, err := jellyfinParseSeason(parent.native)
			if err != nil {
				return jellyfinResponse{}, err
			}
			query += " AND e.title_id=? AND e.season=?"
			args = append(args, titleID, season)
		}
		query += " GROUP BY e.id"
		rows, err := scanAll(s, query, args...)
		if err != nil {
			return jellyfinResponse{}, err
		}
		for _, row := range rows {
			candidates = append(candidates, jellyfinClientHint{
				name: api.JSString(row["name"].JS()), native: rowText(row, "id"),
				kind: "episode", row: row,
			})
		}
	}
	slices.SortStableFunc(candidates, func(a, b jellyfinClientHint) int {
		if order := nameorder.CompareNames(a.name, b.name); order != 0 {
			return order
		}
		return strings.Compare(a.native, b.native)
	})
	total := len(candidates)
	from := min(int(start), total)
	to := min(from+limit, total)
	paged := candidates[from:to]
	pagedTitleRows := []media.Row{}
	needEpisodeFacts := false
	for _, candidate := range paged {
		if candidate.kind == "episode" {
			needEpisodeFacts = true
		} else {
			pagedTitleRows = append(pagedTitleRows, candidate.row)
		}
	}
	art := map[string]map[string]string{}
	if len(pagedTitleRows) > 0 {
		if err := c.aliases.loadTitleIDs(s, pagedTitleRows); err != nil {
			return jellyfinResponse{}, err
		}
		titleIDs := make([]string, len(pagedTitleRows))
		for i, row := range pagedTitleRows {
			titleIDs[i] = rowText(row, "id")
		}
		art, err = jellyfinTitleArtwork(s, pagedTitleRows, titleIDs)
		if err != nil {
			return jellyfinResponse{}, err
		}
	}
	hasEpisodeFacts := false
	if needEpisodeFacts {
		episodeFacts, err := jellyfinTableExists(s, "jellyfin_migration_episode_facts")
		if err != nil {
			return jellyfinResponse{}, err
		}
		episodeArt, err := jellyfinTableExists(s, "jellyfin_migration_episode_art")
		if err != nil {
			return jellyfinResponse{}, err
		}
		hasEpisodeFacts = episodeFacts && episodeArt
	}
	items := make([]any, 0, len(paged))
	for _, candidate := range paged {
		row := candidate.row
		if candidate.kind == "episode" {
			episodeID, titleID := rowText(row, "id"), rowText(row, "title_id")
			id, err := c.aliases.id(s, "episode", episodeID)
			if err != nil {
				return jellyfinResponse{}, err
			}
			seriesID, err := c.aliases.id(s, "series", titleID)
			if err != nil {
				return jellyfinResponse{}, err
			}
			season := api.Number(row["season"].JS())
			fact := jellyfinEpisodeFact{}
			if hasEpisodeFacts {
				fact, err = c.episodeFact(s, titleID, season, episodeID)
				if err != nil {
					return jellyfinResponse{}, err
				}
			}
			name := row["name"].JS()
			if truthy(fact.name) {
				name = fact.name
			}
			hint := jellyfinRow{
				"ItemId": id, "Id": id, "Name": name, "Type": "Episode", "MediaType": "Video",
				"Artists": []any{}, "Series": row["series_name"].JS(), "SeriesId": seriesID,
				"ParentIndexNumber": row["season"].JS(), "IndexNumber": row["number"].JS(),
			}
			if year := row["year"]; year.Truthy() {
				hint["ProductionYear"] = year.JS()
			}
			if duration := api.Number(row["duration"].JS()); duration > 0 {
				hint["RunTimeTicks"] = math.Floor(duration*jellyfinTicks + 0.5)
			}
			if fact.sha != "" {
				tag, err := c.imageTag(s, id, "still", fact.sha)
				if err != nil {
					return jellyfinResponse{}, err
				}
				hint["PrimaryImageTag"] = tag
			}
			items = append(items, hint)
			continue
		}
		native, kind := candidate.native, candidate.kind
		id, err := c.aliases.id(s, kind, native)
		if err != nil {
			return jellyfinResponse{}, err
		}
		typ := "Movie"
		if kind == "series" {
			typ = "Series"
		}
		hint := jellyfinRow{
			"ItemId": id, "Id": id, "Name": row["name"].JS(), "Type": typ, "MediaType": "Video",
			"Artists": []any{},
		}
		if year := row["year"]; year.Truthy() {
			hint["ProductionYear"] = year.JS()
		}
		if kind == "movie" {
			if duration := api.Number(row["duration"].JS()); duration > 0 {
				hint["RunTimeTicks"] = math.Floor(duration*jellyfinTicks + 0.5)
			}
		}
		if sha := art[native]["poster"]; sha != "" {
			tag, err := c.imageTag(s, id, "poster", sha)
			if err != nil {
				return jellyfinResponse{}, err
			}
			hint["PrimaryImageTag"] = tag
		}
		if sha := art[native]["backdrop"]; sha != "" {
			tag, err := c.imageTag(s, id, "backdrop", sha)
			if err != nil {
				return jellyfinResponse{}, err
			}
			hint["BackdropImageTag"] = tag
		}
		items = append(items, hint)
	}
	return jellyfinJSON(jellyfinRow{"SearchHints": items, "TotalRecordCount": total}), nil
}

func (h jellyfinRoutes) itemCounts(c *jellyfinCall, s *api.Scope) (jellyfinResponse, error) {
	countKind := func(kind string) (int64, error) {
		clause, args, err := jellyfinVisibleTitleClause(s, []string{kind}, "")
		if err != nil {
			return 0, err
		}
		var count int64
		err = s.QueryRow("SELECT COUNT(*) FROM titles t WHERE "+clause, args...).Scan(&count)
		return count, err
	}
	movies, err := countKind("movie")
	if err != nil {
		return jellyfinResponse{}, err
	}
	series, err := countKind("series")
	if err != nil {
		return jellyfinResponse{}, err
	}
	scope, scopeArgs, err := s.TitleScopeSQL("t")
	if err != nil {
		return jellyfinResponse{}, err
	}
	fileScope, fileArgs, err := jellyfinFileScope(s)
	if err != nil {
		return jellyfinResponse{}, err
	}
	episodeArgs := append([]any{s.Profile.AgeLimit, s.Profile.AgeLimit}, scopeArgs...)
	episodeArgs = append(episodeArgs, fileArgs...)
	var episodes int64
	if err := s.QueryRow(`SELECT COUNT(*) FROM episodes e JOIN titles t ON t.id=e.title_id
		WHERE t.kind='series' AND `+ageClause+` AND `+scope+`
		AND EXISTS (SELECT 1 FROM files f WHERE f.episode_id=e.id AND f.present=1 AND f.source IN (`+jellyfinOwnedSources(s)+`) AND `+fileScope+`)`,
		episodeArgs...).Scan(&episodes); err != nil {
		return jellyfinResponse{}, err
	}
	var boxSets int64
	exists, err := jellyfinTableExists(s, "collections")
	if err != nil {
		return jellyfinResponse{}, err
	}
	if exists {
		if err := s.QueryRow("SELECT COUNT(*) FROM collections WHERE profile_id=? AND archived_at IS NULL", s.Profile.ID).Scan(&boxSets); err != nil {
			return jellyfinResponse{}, err
		}
	}
	return jellyfinJSON(jellyfinRow{
		"MovieCount": movies, "SeriesCount": series, "EpisodeCount": episodes,
		"ArtistCount": 0, "ProgramCount": 0, "TrailerCount": 0, "SongCount": 0,
		"AlbumCount": 0, "MusicVideoCount": 0, "BoxSetCount": boxSets, "BookCount": 0,
		"ItemCount": movies + series + episodes + boxSets,
	}), nil
}

func (h jellyfinRoutes) jellyfinVisibleStudios(s *api.Scope, rows []media.Row) (map[string]bool, error) {
	studios := map[string]bool{}
	if len(rows) == 0 {
		return studios, nil
	}
	exists, err := jellyfinTableExists(s, "jellyfin_migrations")
	if err != nil || !exists {
		return studios, err
	}
	exists, err = jellyfinTableExists(s, "jellyfin_migration_title_facts")
	if err != nil || !exists {
		return studios, err
	}
	ids := make([]string, len(rows))
	for i, row := range rows {
		ids[i] = rowText(row, "id")
	}
	encoded, err := jsjson.Marshal(ids)
	if err != nil {
		return nil, err
	}
	facts, err := scanAll(s, "SELECT facts FROM jellyfin_migration_title_facts WHERE title_id IN (SELECT value FROM json_each(?))", string(encoded))
	if err != nil {
		return nil, err
	}
	for _, row := range facts {
		value, err := jsjson.Parse(rowText(row, "facts"))
		if err != nil {
			return nil, err
		}
		object, ok := value.(*jsjson.Object)
		if !ok {
			continue
		}
		raw, _ := object.Get("studios")
		list, ok := raw.([]any)
		if !ok {
			continue
		}
		for _, entry := range list {
			if name, ok := entry.(string); ok && name != "" {
				studios[name] = true
			}
		}
	}
	return studios, nil
}

func (h jellyfinRoutes) itemFilters(c *jellyfinCall, s *api.Scope, second bool) (jellyfinResponse, error) {
	rows, err := c.filterTitleRows(s, c.query)
	if err != nil {
		return jellyfinResponse{}, err
	}
	genres, ratings, years := map[string]bool{}, map[string]bool{}, map[int64]bool{}
	for _, row := range rows {
		names, err := jellyfinRowGenres(row)
		if err != nil {
			return jellyfinResponse{}, err
		}
		for _, name := range names {
			genres[name] = true
		}
		if rating := jellyfinOfficialRating(row); rating != "" {
			ratings[rating] = true
		}
		if year := row["year"]; year.Truthy() {
			value := api.Number(year.JS())
			if !math.IsNaN(value) && !math.IsInf(value, 0) && value > 0 && value == math.Trunc(value) {
				years[int64(value)] = true
			}
		}
	}
	genreNames, ratingNames := jellyfinSortedNames(genres), jellyfinSortedNames(ratings)
	if !second {
		return jellyfinJSON(jellyfinRow{
			"Genres": genreNames, "Tags": []any{}, "OfficialRatings": ratingNames,
			"Years": jellyfinSortedYears(years),
		}), nil
	}
	studioNames, err := h.jellyfinVisibleStudios(s, rows)
	if err != nil {
		return jellyfinResponse{}, err
	}
	genreItems := make([]any, 0, len(genreNames))
	for _, name := range genreNames {
		id, err := c.aliases.id(s, "genre", name)
		if err != nil {
			return jellyfinResponse{}, err
		}
		genreItems = append(genreItems, jellyfinRow{"Name": name, "Id": id})
	}
	studioItems := []any{}
	for _, name := range jellyfinSortedNames(studioNames) {
		id, err := c.aliases.id(s, "studio", name)
		if err != nil {
			return jellyfinResponse{}, err
		}
		studioItems = append(studioItems, jellyfinRow{"Name": name, "Id": id})
	}
	return jellyfinJSON(jellyfinRow{
		"Genres": genreItems, "Studios": studioItems, "Tags": []any{}, "OfficialRatings": ratingNames,
	}), nil
}

func (h jellyfinRoutes) visibleGenres(s *api.Scope, rows []media.Row) (map[string]bool, error) {
	genres := map[string]bool{}
	for _, row := range rows {
		names, err := jellyfinRowGenres(row)
		if err != nil {
			return nil, err
		}
		for _, name := range names {
			genres[name] = true
		}
	}
	return genres, nil
}

func (h jellyfinRoutes) genreDTO(c *jellyfinCall, s *api.Scope, name string) (jellyfinRow, error) {
	id, err := c.aliases.id(s, "genre", name)
	if err != nil {
		return nil, err
	}
	return jellyfinRow{
		"Name": name, "ServerId": c.config.id, "Id": id, "Type": "Genre", "ChannelId": nil,
	}, nil
}

func (h jellyfinRoutes) genres(c *jellyfinCall, s *api.Scope) (jellyfinResponse, error) {
	rows, err := c.filterTitleRows(s, c.query)
	if err != nil {
		return jellyfinResponse{}, err
	}
	genres, err := h.visibleGenres(s, rows)
	if err != nil {
		return jellyfinResponse{}, err
	}
	names := jellyfinSortedNames(genres)
	if term := c.query.text("searchTerm"); term != "" {
		needle := jsunicode.ToLower(term)
		filtered := names[:0]
		for _, name := range names {
			if strings.Contains(jsunicode.ToLower(name), needle) {
				filtered = append(filtered, name)
			}
		}
		names = filtered
	}
	directions := c.query.lowerList("sortOrder")
	if len(directions) > 0 && strings.HasPrefix(directions[0], "desc") {
		slices.Reverse(names)
	}
	page, err := c.query.page()
	if err != nil {
		return jellyfinResponse{}, err
	}
	items := make([]any, 0, len(names))
	for _, name := range names {
		item, err := h.genreDTO(c, s, name)
		if err != nil {
			return jellyfinResponse{}, err
		}
		items = append(items, item)
	}
	return jellyfinJSON(page.page(items)), nil
}

func (h jellyfinRoutes) genreByNameRow(c *jellyfinCall, s *api.Scope, name string) (jellyfinRow, error) {
	clause, args, err := jellyfinVisibleTitleClause(s, []string{"movie", "series"}, "")
	if err != nil {
		return nil, err
	}
	rows, err := scanAll(s, jellyfinTitleSelect+" WHERE "+clause, args...)
	if err != nil {
		return nil, err
	}
	genres, err := h.visibleGenres(s, rows)
	if err != nil {
		return nil, err
	}
	canonical := ""
	for _, candidate := range jellyfinSortedNames(genres) {
		if strings.EqualFold(candidate, name) {
			canonical = candidate
			break
		}
	}
	if canonical == "" {
		return nil, api.Fail(404, "Item not found.")
	}
	return h.genreDTO(c, s, canonical)
}

func (h jellyfinRoutes) genreByName(c *jellyfinCall, s *api.Scope, name string) (jellyfinResponse, error) {
	item, err := h.genreByNameRow(c, s, name)
	return jellyfinJSON(item), err
}

type jellyfinSimilarMatch struct {
	row    media.Row
	shared int
	name   string
	id     string
}

func (h jellyfinRoutes) similar(c *jellyfinCall, s *api.Scope, id string, q jellyfinQuery) (jellyfinResponse, error) {
	start, err := q.number("startIndex", 0)
	if err != nil {
		return jellyfinResponse{}, err
	}
	limitValue, err := q.number("limit", 12)
	if err != nil {
		return jellyfinResponse{}, err
	}
	if limitValue < 0 {
		return jellyfinResponse{}, api.Fail(400, "Limit must be between 0 and 100.")
	}
	start = max(0, min(start, 1000000))
	limit := int(min(limitValue, 100))
	ref, err := c.requireRef(s, id, "movie", "series")
	if err != nil {
		return jellyfinResponse{}, err
	}
	target, err := jellyfinTitleRow(s, ref.native, ref.kind)
	if err != nil {
		return jellyfinResponse{}, err
	}
	targetGenres, err := jellyfinRowGenres(target)
	if err != nil {
		return jellyfinResponse{}, err
	}
	targetSet := map[string]bool{}
	for _, genre := range targetGenres {
		targetSet[jsunicode.ToLower(genre)] = true
	}
	response := jellyfinPage([]any{}, 0, start)
	if len(targetSet) == 0 {
		return jellyfinJSON(response), nil
	}
	clause, args, err := jellyfinVisibleTitleClause(s, []string{ref.kind}, "")
	if err != nil {
		return jellyfinResponse{}, err
	}
	rows, err := scanAll(s, jellyfinTitleSelect+" WHERE "+clause, args...)
	if err != nil {
		return jellyfinResponse{}, err
	}
	matches := []jellyfinSimilarMatch{}
	for _, row := range rows {
		native := rowText(row, "id")
		if native == ref.native {
			continue
		}
		genres, err := jellyfinRowGenres(row)
		if err != nil {
			return jellyfinResponse{}, err
		}
		seen := map[string]bool{}
		shared := 0
		for _, genre := range genres {
			key := jsunicode.ToLower(genre)
			if targetSet[key] && !seen[key] {
				seen[key] = true
				shared++
			}
		}
		if shared == 0 {
			continue
		}
		matches = append(matches, jellyfinSimilarMatch{row: row, shared: shared, name: rowText(row, "name"), id: native})
	}
	slices.SortStableFunc(matches, func(a, b jellyfinSimilarMatch) int {
		if a.shared != b.shared {
			if a.shared > b.shared {
				return -1
			}
			return 1
		}
		if order := nameorder.CompareNames(a.name, b.name); order != 0 {
			return order
		}
		return strings.Compare(a.id, b.id)
	})
	total := len(matches)
	from := min(int(start), total)
	to := min(from+limit, total)
	pageRows := make([]media.Row, 0, to-from)
	for _, match := range matches[from:to] {
		pageRows = append(pageRows, match.row)
	}
	items, err := c.titleItems(s, pageRows, "")
	if err != nil {
		return jellyfinResponse{}, err
	}
	return jellyfinJSON(jellyfinPage(items, int64(total), start)), nil
}

func (h jellyfinRoutes) theme(c *jellyfinCall, s *api.Scope, id, kind string) (jellyfinResponse, error) {
	if _, err := h.item(c, s, id, []string{"movie", "series", "season", "episode"}); err != nil {
		return jellyfinResponse{}, err
	}
	owner, err := c.aliases.id(s, "user", s.Profile.ID)
	if err != nil {
		return jellyfinResponse{}, err
	}
	emptyResult := func() jellyfinRow {
		return jellyfinRow{"Items": []any{}, "TotalRecordCount": 0, "StartIndex": 0, "OwnerId": owner}
	}
	if kind == "media" {
		return jellyfinJSON(jellyfinRow{
			"ThemeVideosResult": emptyResult(), "ThemeSongsResult": emptyResult(),
			"SoundtrackSongsResult": emptyResult(),
		}), nil
	}
	return jellyfinJSON(emptyResult()), nil
}

func (h jellyfinRoutes) groupingOptions() jellyfinResponse {
	return jellyfinJSON([]any{})
}

func jellyfinLocalization(key string) jellyfinResponse {
	switch key {
	case "options":
		return jellyfinJSON([]any{
			jellyfinRow{"Name": "English", "Value": "en-US"},
			jellyfinRow{"Name": "Português (Portugal)", "Value": "pt-PT"},
		})
	case "countries":
		return jellyfinJSON([]any{
			jellyfinRow{"Name": "United States", "DisplayName": "United States", "TwoLetterISORegionName": "US", "ThreeLetterISORegionName": "USA"},
			jellyfinRow{"Name": "Portugal", "DisplayName": "Portugal", "TwoLetterISORegionName": "PT", "ThreeLetterISORegionName": "PRT"},
		})
	case "cultures":
		return jellyfinJSON([]any{
			jellyfinRow{"Name": "en-US", "DisplayName": "English (United States)", "TwoLetterISOLanguageName": "en", "ThreeLetterISOLanguageName": "eng", "ThreeLetterISOLanguageNames": []any{"eng"}},
			jellyfinRow{"Name": "pt-PT", "DisplayName": "Portuguese (Portugal)", "TwoLetterISOLanguageName": "pt", "ThreeLetterISOLanguageName": "por", "ThreeLetterISOLanguageNames": []any{"por"}},
		})
	case "parentalratings":
		return jellyfinJSON([]any{
			jellyfinRow{"Name": "G", "Value": 1},
			jellyfinRow{"Name": "PG", "Value": 2},
			jellyfinRow{"Name": "PG-13", "Value": 3},
			jellyfinRow{"Name": "R", "Value": 4},
			jellyfinRow{"Name": "NC-17", "Value": 5},
		})
	}
	return jellyfinJSON([]any{})
}

func (h jellyfinRoutes) readClient(c *jellyfinCall, s *api.Scope) (jellyfinResponse, error) {
	switch {
	case jellyfinSearchHints.MatchString(c.path):
		return h.searchHints(c, s)
	case jellyfinItemCounts.MatchString(c.path):
		return h.itemCounts(c, s)
	case jellyfinItemFilters.MatchString(c.path):
		return h.itemFilters(c, s, c.path == "items/filters2")
	case jellyfinGenreList.MatchString(c.path):
		return h.genres(c, s)
	case len(c.parts) == 2 && strings.EqualFold(c.parts[0], "genres"):
		return h.genreByName(c, s, c.parts[1])
	case jellyfinClientSimilar.MatchString(c.path):
		return h.similar(c, s, c.parts[len(c.parts)-2], c.query)
	case jellyfinClientTheme.MatchString(c.path):
		match := jellyfinClientTheme.FindStringSubmatch(c.path)
		return h.theme(c, s, c.parts[len(c.parts)-2], match[1])
	case jellyfinGroupingOptions.MatchString(c.path):
		return h.groupingOptions(), nil
	case jellyfinLocalizationPath.MatchString(c.path):
		match := jellyfinLocalizationPath.FindStringSubmatch(c.path)
		return jellyfinLocalization(match[1]), nil
	}
	return jellyfinResponse{}, api.Fail(404, "Not found.")
}
