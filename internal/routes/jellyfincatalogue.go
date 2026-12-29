package routes

import (
	"crypto/rand"
	"database/sql"
	"errors"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsunicode"
	"lantern/internal/media"
)

const jellyfinTicks = 10000000

var (
	jellyfinItemList   = regexp.MustCompile(`^(users/[^/]+/)?items$`)
	jellyfinLatest     = regexp.MustCompile(`^(users/[^/]+/)?items/latest$`)
	jellyfinViews      = regexp.MustCompile(`^(library/mediafolders|userviews|users/[^/]+/views)$`)
	jellyfinItemDetail = regexp.MustCompile(`^(?:users/[^/]+/)?items/([^/]+)$`)
	jellyfinFeatures   = regexp.MustCompile(`^(?:users/[^/]+/)?items/([^/]+)/(intros|localtrailers|specialfeatures)$`)
	jellyfinSegments   = regexp.MustCompile(`^mediasegments/([^/]+)$`)
	jellyfinSeriesList = regexp.MustCompile(`^shows/([^/]+)/(seasons|episodes)$`)
	jellyfinLibraryID  = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$`)
)

func (c *jellyfinCall) hasCatalogueRead() bool {
	if strings.HasPrefix(c.path, "items/remotesearch") {
		return false
	}
	return jellyfinViews.MatchString(c.path) || jellyfinItemList.MatchString(c.path) ||
		jellyfinLatest.MatchString(c.path) || jellyfinItemDetail.MatchString(c.path) ||
		jellyfinFeatures.MatchString(c.path) || jellyfinSeriesList.MatchString(c.path) ||
		jellyfinSegments.MatchString(c.path) || jellyfinPlaylistItems.MatchString(c.path) ||
		jellyfinResumePath.MatchString(c.path) || c.path == "shows/nextup" ||
		c.hasClientCatalogueRead()
}

func jellyfinPage(items []any, total int64, start float64) map[string]any {
	if items == nil {
		items = []any{}
	}
	return map[string]any{"Items": items, "TotalRecordCount": total, "StartIndex": start}
}

type jellyfinPaging struct {
	start float64
	limit int
}

func (p jellyfinPaging) page(items []any) map[string]any {
	start := min(int(p.start), len(items))
	end := min(start+p.limit, len(items))
	return jellyfinPage(items[start:end], int64(len(items)), p.start)
}

func (q jellyfinQuery) page() (jellyfinPaging, error) {
	start, err := q.number("startIndex", 0)
	if err != nil {
		return jellyfinPaging{}, err
	}
	limit, err := q.number("limit", 20000)
	if err != nil {
		return jellyfinPaging{}, err
	}
	if q.text("limit") != "" && (limit < 0 || limit > 1000) {
		return jellyfinPaging{}, api.Fail(400, "Limit must be between 0 and 1000.")
	}
	return jellyfinPaging{start: max(0, min(start, 1000000)), limit: int(limit)}, nil
}

func (q jellyfinQuery) bool(key string) bool {
	return strings.EqualFold(q.text(key), "true")
}

func (q jellyfinQuery) lowerList(key string) []string {
	values := q.list(key)
	for i, v := range values {
		values[i] = jsunicode.ToLower(v)
	}
	return values
}

func (q jellyfinQuery) onlyOtherMediaTypes() bool {
	types := q.lowerList("mediatypes")
	return len(types) > 0 && !slices.Contains(types, "video")
}

func (c *jellyfinCall) bitrateTest() (jellyfinResponse, error) {
	size, err := c.query.number("size", 102400)
	if err != nil {
		return jellyfinResponse{}, err
	}
	if math.Trunc(size) != size || size < 1 || size > 10485760 {
		return jellyfinResponse{}, api.Fail(400, "Size must be between 1 and 10485760 bytes.")
	}
	raw := make([]byte, int(size))
	if c.request.HTTP.Method != http.MethodHead {
		if _, err := rand.Read(raw); err != nil {
			return jellyfinResponse{}, err
		}
	}
	return jellyfinResponse{
		status: 200, raw: raw, header: http.Header{
			"Content-Type": {"application/octet-stream"}, "Cache-Control": {"no-store"},
		},
	}, nil
}

func (h jellyfinRoutes) readCatalogue(c *jellyfinCall, s *api.Scope) (jellyfinResponse, error) {
	switch {
	case jellyfinViews.MatchString(c.path):
		views, err := h.views(c, s, c.path != "library/mediafolders")
		return jellyfinJSON(jellyfinPage(views, int64(len(views)), 0)), err
	case jellyfinItemList.MatchString(c.path):
		return h.items(c, s)
	case jellyfinLatest.MatchString(c.path):
		return h.latest(c, s)
	case jellyfinResumePath.MatchString(c.path):
		return h.resume(c, s)
	case c.path == "shows/nextup":
		return h.nextUp(c, s)
	}
	if matches := jellyfinFeatures.FindStringSubmatch(c.path); matches != nil {
		if _, err := h.item(c, s, matches[1], []string{"movie", "series", "season", "episode"}); err != nil {
			return jellyfinResponse{}, err
		}
		if matches[2] == "intros" {
			return jellyfinJSON(jellyfinPage(nil, 0, 0)), nil
		}
		return jellyfinJSON([]any{}), nil
	}
	if matches := jellyfinSegments.FindStringSubmatch(c.path); matches != nil {
		if _, err := h.item(c, s, matches[1], []string{"movie", "episode"}); err != nil {
			return jellyfinResponse{}, err
		}
		return jellyfinJSON(jellyfinPage(nil, 0, 0)), nil
	}
	if matches := jellyfinSeriesList.FindStringSubmatch(c.path); matches != nil {
		return h.seriesList(c, s, matches[1], matches[2])
	}
	if matches := jellyfinPlaylistItems.FindStringSubmatch(c.path); matches != nil {
		ref, err := c.requireRef(s, matches[1], "playlist")
		if err != nil {
			return jellyfinResponse{}, err
		}
		return h.organisationItems(c, s, ref, nil)
	}
	if matches := jellyfinItemDetail.FindStringSubmatch(c.path); matches != nil {
		item, err := h.itemDetail(c, s, matches[1])
		return jellyfinJSON(item), err
	}
	if c.request.Standalone() {
		return jellyfinResponse{}, api.Fail(404, "Not found.")
	}
	return jellyfinResponse{}, api.ErrUnproven
}

func (h jellyfinRoutes) views(c *jellyfinCall, s *api.Scope, includeOrganisation bool) ([]any, error) {
	restricted, allowed, err := s.LibraryAccess()
	if err != nil {
		return nil, err
	}
	items := []any{}
	for _, library := range h.options.Media.Resolve().Libraries {
		if !library.Online || library.Problem != "" || restricted && !slices.Contains(allowed, library.ID) {
			continue
		}
		id, err := c.aliases.id(s, "library", library.ID)
		if err != nil {
			return nil, err
		}
		item := map[string]any{
			"Name": library.Name, "ServerId": c.config.id, "Id": id, "Type": "CollectionFolder",
			"IsFolder": true, "LocationType": "FileSystem", "ImageTags": map[string]any{},
			"BackdropImageTags": []any{}, "PlayAccess": "Full", "DisplayPreferencesId": id,
		}
		switch library.Kind {
		case "movies":
			item["CollectionType"] = "movies"
		case "series":
			item["CollectionType"] = "tvshows"
		}
		items = append(items, item)
	}
	if includeOrganisation {
		organisation, err := h.organisation(c, s)
		if err != nil {
			return nil, err
		}
		views, err := organisation.views()
		if err != nil {
			return nil, err
		}
		items = append(items, views...)
	}
	return items, nil
}

func (h jellyfinRoutes) items(c *jellyfinCall, s *api.Scope) (jellyfinResponse, error) {
	q := c.query
	if q.onlyOtherMediaTypes() {
		start, err := q.number("startIndex", 0)
		return jellyfinJSON(jellyfinPage(nil, 0, start)), err
	}
	_, hasIDs := q.values["ids"]
	if hasIDs {
		return h.itemsByID(c, s)
	}
	if _, err := q.number("startIndex", 0); err != nil {
		return jellyfinResponse{}, err
	}
	if _, err := q.number("limit", 0); err != nil {
		return jellyfinResponse{}, err
	}
	parent, err := c.requireParent(s)
	if err != nil {
		return jellyfinResponse{}, err
	}
	includes := q.lowerList("includeItemTypes")
	_, hasGenreIDs := q.values["genreids"]
	_, hasStudioIDs := q.values["studioids"]
	_, hasOfficialRatings := q.values["officialratings"]
	if parent.kind == "" && !q.bool("recursive") && len(includes) == 0 && q.text("searchTerm") == "" &&
		len(q.list("filters")) == 0 && !hasGenreIDs && !hasStudioIDs && !hasOfficialRatings {
		views, err := h.views(c, s, false)
		return jellyfinJSON(jellyfinPage(views, int64(len(views)), 0)), err
	}
	if parent.kind == "series" || parent.kind == "season" {
		return h.seriesItems(c, s, parent, includes)
	}
	if parent.kind != "" && parent.kind != "library" || parent.kind == "" && len(includes) > 0 && jellyfinOrganisationOnly(includes) {
		return h.organisationItems(c, s, parent, includes)
	}
	page, err := q.page()
	if err != nil {
		return jellyfinResponse{}, err
	}
	items, total, err := h.titleListing(c, s, parent.native, q, page, true)
	return jellyfinJSON(jellyfinPage(items, total, page.start)), err
}

func jellyfinOrganisationOnly(includes []string) bool {
	for _, include := range includes {
		if include != "playlist" && include != "boxset" {
			return false
		}
	}
	return true
}

func (c *jellyfinCall) requireParent(s *api.Scope) (jellyfinRef, error) {
	if parent := c.query.text("parentId"); parent != "" {
		return c.requireRef(s, parent, "library", "series", "season", "view", "playlist", "collection")
	}
	return jellyfinRef{}, nil
}

func (c *jellyfinCall) requireRef(s *api.Scope, id string, kinds ...string) (jellyfinRef, error) {
	ref, err := c.aliases.resolve(s, id, kinds...)
	if err == nil && ref.kind == "" {
		err = api.Fail(404, "Item not found.")
	}
	return ref, err
}

func (h jellyfinRoutes) itemsByID(c *jellyfinCall, s *api.Scope) (jellyfinResponse, error) {
	if _, err := c.query.number("startIndex", 0); err != nil {
		return jellyfinResponse{}, err
	}
	if _, err := c.query.number("limit", 0); err != nil {
		return jellyfinResponse{}, err
	}
	ids := c.query.list("ids")
	if len(ids) > 200 {
		return jellyfinResponse{}, api.Fail(400, "Request at most 200 ids at once.")
	}
	page, err := c.query.page()
	if err != nil {
		return jellyfinResponse{}, err
	}
	items := []any{}
	sources := slices.Contains(c.query.lowerList("fields"), "mediasources")
	for _, id := range ids {
		ref, err := c.aliases.resolve(s, id, "library", "movie", "series", "season", "episode")
		if err != nil {
			return jellyfinResponse{}, err
		}
		if ref.kind == "" {
			continue
		}
		item, err := h.itemFor(c, s, ref)
		if err != nil {
			var known *api.Error
			if errors.As(err, &known) && known.Status == 404 {
				continue
			}
			return jellyfinResponse{}, err
		}
		if sources && (ref.kind == "movie" || ref.kind == "episode") {
			if err := c.addMediaSources(s, item.(jellyfinRow), ref); err != nil {
				return jellyfinResponse{}, err
			}
		}
		items = append(items, item)
	}
	return jellyfinJSON(page.page(items)), nil
}

func (h jellyfinRoutes) latest(c *jellyfinCall, s *api.Scope) (jellyfinResponse, error) {
	if c.query.onlyOtherMediaTypes() {
		return jellyfinJSON([]any{}), nil
	}
	limit, err := c.query.number("limit", 20)
	if err != nil {
		return jellyfinResponse{}, err
	}
	parent := jellyfinRef{}
	if id := c.query.text("parentId"); id != "" {
		parent, err = c.requireRef(s, id, "library")
		if err != nil {
			return jellyfinResponse{}, err
		}
	}
	q := jellyfinQuery{values: map[string]string{
		"includeitemtypes": c.query.text("includeItemTypes"),
		"sortby":           "DateCreated", "sortorder": "Descending",
	}}
	items, _, err := h.titleListing(c, s, parent.native, q, jellyfinPaging{limit: int(max(0, min(100, limit)))}, false)
	if items == nil {
		items = []any{}
	}
	return jellyfinJSON(items), err
}

func jellyfinFileScope(s *api.Scope) (string, []any, error) {
	restricted, allowed, err := s.LibraryAccess()
	if err != nil || !restricted {
		return "1", nil, err
	}
	ids := []string{}
	for _, id := range allowed {
		if jellyfinLibraryID.MatchString(id) {
			ids = append(ids, id)
		}
	}
	encoded, err := jsjson.Marshal(ids)
	return "f.library_id IN (SELECT value FROM json_each(?))", []any{string(encoded)}, err
}

func jellyfinTitleKinds(q jellyfinQuery) []string {
	includes, excludes := q.lowerList("includeItemTypes"), q.lowerList("excludeItemTypes")
	want := []string{}
	for _, kind := range []string{"movie", "series"} {
		if (len(includes) == 0 || slices.Contains(includes, kind)) && !slices.Contains(excludes, kind) {
			want = append(want, kind)
		}
	}
	return want
}

func (h jellyfinRoutes) titleListing(c *jellyfinCall, s *api.Scope, library string, q jellyfinQuery, page jellyfinPaging, includeSource bool) ([]any, int64, error) {
	kinds := jellyfinTitleKinds(q)
	if len(kinds) == 0 {
		return nil, 0, nil
	}
	var args []any
	for _, kind := range kinds {
		args = append(args, kind)
	}
	scope, scopeArgs, err := s.TitleScopeSQL("t")
	if err != nil {
		return nil, 0, err
	}
	fileScope, fileArgs, err := jellyfinFileScope(s)
	if err != nil {
		return nil, 0, err
	}
	owned := "EXISTS (SELECT 1 FROM files f WHERE f.title_id=t.id AND f.present=1 AND f.source IN ('library','download'"
	if s.DemoFlag() == 1 {
		owned += ",'demo'"
	}
	owned += ")"
	where := []string{"t.kind IN (" + strings.TrimSuffix(strings.Repeat("?,", len(kinds)), ",") + ")", ageClause, scope}
	args = append(args, s.Profile.AgeLimit, s.Profile.AgeLimit)
	args = append(args, scopeArgs...)
	if library != "" {
		owned += " AND f.library_id=?"
		args = append(args, library)
	}
	where = append(where, owned+" AND "+fileScope+")")
	args = append(args, fileArgs...)
	where, args, err = jellyfinFilters(q, s, fileScope, fileArgs, where, args)
	if err != nil {
		return nil, 0, err
	}
	clause := strings.Join(where, " AND ")
	var total int64
	if err := s.QueryRow("SELECT COUNT(*) FROM titles t LEFT JOIN title_metadata m ON m.title_id=t.id AND m.kind=t.kind WHERE "+clause, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	order, orderArgs := jellyfinSort(q, s.Profile.ID, fileScope, fileArgs)
	var rows []media.Row
	if page.limit > 0 {
		if page.start != math.Trunc(page.start) {
			return nil, 0, api.Fail(500, api.MessageInternal)
		}
		args = append(args, orderArgs...)
		args = append(args, page.limit, page.start)
		rows, err = scanAll(s, jellyfinTitleSelect+" WHERE "+clause+" ORDER BY "+order+",t.rowid LIMIT ? OFFSET ?", args...)
		if err != nil {
			return nil, 0, err
		}
	}
	parent := ""
	if library != "" {
		parent, err = c.aliases.id(s, "library", library)
		if err != nil {
			return nil, 0, err
		}
	}
	items, err := c.titleItems(s, rows, parent)
	if err == nil && includeSource && slices.Contains(q.lowerList("fields"), "mediasources") {
		for i, row := range rows {
			if rowText(row, "kind") == "movie" {
				if err := c.addMediaSources(s, items[i].(jellyfinRow), jellyfinRef{"movie", rowText(row, "id")}); err != nil {
					return nil, 0, err
				}
			}
		}
	}
	return items, total, err
}

func jellyfinScopedProgress(fileScope string) string {
	if fileScope == "1" {
		return "1"
	}
	return `(p.item_id=t.id OR EXISTS (SELECT 1 FROM files f WHERE f.title_id=t.id
		AND f.episode_id=p.item_id AND f.present=1 AND ` + fileScope + "))"
}

func jellyfinAliasNativeNames(s *api.Scope, kind string, values []string) ([]string, error) {
	names := []string{}
	seen := map[string]bool{}
	for _, value := range values {
		id := jellyfinID(value)
		if id == "" {
			continue
		}
		var native string
		err := s.QueryRow("SELECT native_id FROM jellyfin_compat_aliases WHERE alias=? AND kind=?", id, kind).Scan(&native)
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if native != "" && !seen[native] {
			seen[native] = true
			names = append(names, native)
		}
	}
	return names, nil
}

func jellyfinFilters(q jellyfinQuery, s *api.Scope, fileScope string, fileArgs []any, where []string, args []any) ([]string, []any, error) {
	profile := s.Profile.ID
	add := func(clause string, values ...any) {
		where = append(where, clause)
		args = append(args, values...)
	}
	if term := q.text("searchTerm"); term != "" {
		escaped := strings.NewReplacer("\\", "\\\\", "%", "\\%", "_", "\\_").Replace(jellyfinClip(term, 100))
		add("t.name LIKE ? ESCAPE '\\'", "%"+escaped+"%")
	}
	filters := q.lowerList("filters")
	if slices.Contains(filters, "isfavorite") || q.bool("isFavorite") {
		add("(EXISTS (SELECT 1 FROM favorites fv WHERE fv.profile_id=? AND fv.title_id=t.id) OR EXISTS (SELECT 1 FROM recommendation_feedback rf WHERE rf.profile_id=? AND rf.title_id=t.id AND rf.signal='like'))", profile, profile)
	}
	played := `(CASE WHEN t.kind='movie' THEN EXISTS (SELECT 1 FROM progress p WHERE p.profile_id=? AND p.item_id=t.id AND p.completed=1)
		ELSE NOT EXISTS (SELECT 1 FROM episodes e WHERE e.title_id=t.id AND EXISTS (SELECT 1 FROM files f WHERE f.episode_id=e.id AND f.present=1 AND ` + fileScope + `)
		AND NOT EXISTS (SELECT 1 FROM progress p WHERE p.profile_id=? AND p.item_id=e.id AND p.completed=1)) END)`
	if slices.Contains(filters, "isplayed") || q.bool("isPlayed") {
		add(played, append(append([]any{profile}, fileArgs...), profile)...)
	}
	if slices.Contains(filters, "isunplayed") || strings.EqualFold(q.text("isPlayed"), "false") {
		add("NOT "+played, append(append([]any{profile}, fileArgs...), profile)...)
	}
	if slices.Contains(filters, "isresumable") {
		add(`EXISTS (SELECT 1 FROM progress p WHERE p.profile_id=? AND p.title_id=t.id AND p.completed=0 AND p.position>0 AND `+jellyfinScopedProgress(fileScope)+")",
			append([]any{profile}, fileArgs...)...)
	}
	var years []any
	for _, value := range q.list("years") {
		if year := api.Number(value); math.Abs(year) <= 9007199254740991 && year == math.Trunc(year) {
			years = append(years, year)
		}
	}
	if len(years) > 0 {
		add("t.year IN ("+strings.TrimSuffix(strings.Repeat("?,", len(years)), ",")+")", years...)
	}
	for _, genre := range q.list("genres") {
		add("EXISTS (SELECT 1 FROM json_each(t.genres) g WHERE g.value=? COLLATE NOCASE)", genre)
	}
	if _, provided := q.values["genreids"]; provided {
		names, err := jellyfinAliasNativeNames(s, "genre", q.list("genreIds"))
		if err != nil {
			return nil, nil, err
		}
		if len(names) == 0 {
			add("0")
		} else {
			parts := make([]string, len(names))
			values := make([]any, len(names))
			for i, name := range names {
				parts[i] = "EXISTS (SELECT 1 FROM json_each(t.genres) g WHERE g.value=? COLLATE NOCASE)"
				values[i] = name
			}
			add("("+strings.Join(parts, " OR ")+")", values...)
		}
	}
	if _, provided := q.values["studioids"]; provided {
		names, err := jellyfinAliasNativeNames(s, "studio", q.list("studioIds"))
		if err != nil {
			return nil, nil, err
		}
		if len(names) > 0 {
			ready := true
			for _, table := range []string{"jellyfin_migrations", "jellyfin_migration_title_facts"} {
				exists, err := jellyfinTableExists(s, table)
				if err != nil {
					return nil, nil, err
				}
				ready = ready && exists
			}
			if !ready {
				names = nil
			}
		}
		if len(names) == 0 {
			add("0")
		} else {
			parts := make([]string, len(names))
			values := make([]any, len(names))
			for i, name := range names {
				parts[i] = "EXISTS (SELECT 1 FROM jellyfin_migration_title_facts f, json_each(f.facts,'$.studios') st WHERE f.title_id=t.id AND st.value=?)"
				values[i] = name
			}
			add("("+strings.Join(parts, " OR ")+")", values...)
		}
	}
	if _, provided := q.values["officialratings"]; provided {
		ratings := q.list("officialRatings")
		if len(ratings) == 0 {
			add("0")
		} else {
			values := make([]any, len(ratings))
			for i, rating := range ratings {
				values[i] = rating
			}
			expression := `COALESCE(NULLIF(substr(json_extract(m.details,'$.certification'),1,20),''), CASE WHEN t.age_rating IS NULL THEN '' ELSE CAST(t.age_rating AS TEXT) END)`
			add(expression+" COLLATE NOCASE IN ("+strings.TrimSuffix(strings.Repeat("?,", len(ratings)), ",")+")", values...)
		}
	}
	return where, args, nil
}

func jellyfinSort(q jellyfinQuery, profile, fileScope string, fileArgs []any) (string, []any) {
	fields, directions := q.lowerList("sortBy"), q.lowerList("sortOrder")
	var order []string
	var args []any
	for i, field := range fields {
		column := "t.name COLLATE lantern_name"
		switch field {
		case "productionyear", "premieredate":
			column = "t.year"
		case "datecreated", "datelastcontentadded":
			column = "t.created_at"
		case "runtime":
			column = "t.duration"
		case "dateplayed":
			column = "(SELECT MAX(p.activity_order) FROM progress p WHERE p.profile_id=? AND p.title_id=t.id AND " + jellyfinScopedProgress(fileScope) + ")"
			args = append(args, profile)
			args = append(args, fileArgs...)
		case "random":
			column = "RANDOM()"
		}
		direction := " ASC"
		if len(directions) > 0 {
			index := 0
			if i < len(directions) {
				index = i
			}
			if strings.HasPrefix(directions[index], "desc") {
				direction = " DESC"
			}
		}
		order = append(order, column+direction)
	}
	if len(order) == 0 {
		return "t.name COLLATE lantern_name ASC", nil
	}
	return strings.Join(order, ","), args
}

const jellyfinTitleSelect = `SELECT t.*,m.provider_id tmdb_id,m.details tmdb_details FROM titles t
	LEFT JOIN title_metadata m ON m.title_id=t.id AND m.kind=t.kind`
