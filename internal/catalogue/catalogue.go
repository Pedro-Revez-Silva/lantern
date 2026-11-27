package catalogue

import (
	"errors"
	"math"
	"regexp"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/media"
)

type Filters map[string]string

var libraryIDPattern = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$`)

func (m *Model) idSet(query string, args ...any) (map[any]bool, error) {
	rows, err := m.all(query, args...)
	if err != nil {
		return nil, err
	}
	out := map[any]bool{}
	for _, row := range rows {
		out[js(row, "title_id")] = true
	}
	return out, nil
}

func (m *Model) visibility() error {
	if m.consolidated != nil {
		return nil
	}
	m.consolidated, m.hidden = map[string]bool{}, map[string]bool{}
	present, err := m.table("title_redirects")
	if err != nil {
		return err
	}
	if present {
		rows, err := m.all("SELECT old_id FROM title_redirects")
		if err != nil {
			return err
		}
		for _, row := range rows {
			m.consolidated[api.JSString(js(row, "old_id"))] = true
		}
	}
	if !m.restricted {
		return nil
	}
	encoded, err := jsjson.Marshal(m.allowedList())
	if err != nil {
		return err
	}
	rows, err := m.all(`SELECT DISTINCT f.title_id FROM files f WHERE NOT EXISTS (
           SELECT 1 FROM files g WHERE g.title_id=f.title_id AND g.library_id IN (SELECT value FROM json_each(?)))`, string(encoded))
	if err != nil {
		return err
	}
	for _, row := range rows {
		m.hidden[api.JSString(js(row, "title_id"))] = true
	}
	return nil
}

func (m *Model) VisibleRow(row media.Row, otherID any) (bool, error) {
	visible, err := m.Visible(row)
	if err != nil || !visible || otherID == nil {
		return visible, err
	}
	return !m.hidden[api.JSString(otherID)], nil
}

func (m *Model) Visible(row media.Row) (bool, error) {
	if m.profile.AgeLimit != nil {
		rating := js(row, "age_rating")
		if rating == nil || !(api.Number(rating) <= api.Number(m.profile.AgeLimit)) {
			return false, nil
		}
	}
	if err := m.visibility(); err != nil {
		return false, err
	}
	id := api.JSString(js(row, "id"))
	return !m.consolidated[id] && !m.hidden[id], nil
}

type candidate struct {
	m          *Model
	row        media.Row
	requested  bool
	inList     bool
	favourite  bool
	liked      bool
	active     bool
	genres     any
	title      *Title
	available  *bool
	titleError error
}

func (c *candidate) details() (*Title, error) {
	if c.title == nil && c.titleError == nil {
		var full media.Row
		if full, c.titleError = c.m.fullRow(c.row); c.titleError == nil {
			c.title, c.titleError = c.m.Title(full)
		}
	}
	return c.title, c.titleError
}

func (c *candidate) completed() (bool, error) {
	if !c.active {
		return false, nil
	}
	t, err := c.details()
	return err == nil && t.Completed, err
}

func (c *candidate) position() (float64, error) {
	if !c.active {
		return 0, nil
	}
	t, err := c.details()
	if err != nil {
		return 0, err
	}
	return api.Number(t.Position), nil
}

func (c *candidate) playback() (string, float64, error) {
	if !c.active {
		return "start", 0, nil
	}
	t, err := c.details()
	if err != nil {
		return "", 0, err
	}
	return t.PlaybackAction, t.Progress, nil
}

func (c *candidate) isAvailable() (bool, error) {
	if c.available != nil {
		return *c.available, nil
	}
	var value bool
	if c.active {
		t, err := c.details()
		if err != nil {
			return false, err
		}
		value = t.Available
	} else {
		var err error
		if value, err = c.m.feedAvailability(c.row); err != nil {
			return false, err
		}
	}
	c.available = &value
	return value, nil
}

func (m *Model) feedAvailability(row media.Row) (bool, error) {
	present, err := m.presentFiles(js(row, "id"))
	if err != nil {
		return false, err
	}
	episodes, err := m.titleEpisodes(js(row, "id"))
	if err != nil {
		return false, err
	}
	known := map[string]bool{}
	for _, e := range episodes {
		if id, ok := e["id"].Text(); ok {
			known[id] = true
		}
	}
	kind := js(row, "kind")
	for _, f := range present {
		episode, linked := f["episode_id"].Text()
		if !(kind == any("movie") && f["episode_id"].IsNull()) && !(kind == any("series") && linked && known[episode]) {
			continue
		}
		if !m.media.Readable(text(f, "path")) {
			continue
		}
		whole, err := m.media.WholeFileAllowed(text(f, "id"), text(f, "path"))
		if err != nil {
			return false, err
		}
		if whole && m.fileAllowed(f) {
			return true, nil
		}
	}
	if text(row, "kind") != "series" {
		return false, nil
	}
	playables, err := m.media.EpisodePlayables(api.JSString(js(row, "id")), nil)
	if err != nil {
		return false, err
	}
	for episode, list := range playables {
		if !known[episode] {
			continue
		}
		for _, p := range list {
			ok, err := m.playableAllowed(js(row, "id"), p)
			if err != nil {
				return false, err
			}
			if ok {
				return true, nil
			}
		}
	}
	return false, nil
}

func unitsContain(haystack, needle string) bool {
	h, n := jsstring.Units(haystack), jsstring.Units(needle)
	if len(n) == 0 {
		return true
	}
	for i := 0; i+len(n) <= len(h); i++ {
		if slices.Equal(h[i:i+len(n)], n) {
			return true
		}
	}
	return false
}

var errNotArray = errors.New("catalogue: genres are not a list or text")

func genreMatches(genres any, genre string) (bool, error) {
	switch list := genres.(type) {
	case []any:
		for _, item := range list {
			if item == any(genre) {
				return true, nil
			}
		}
		return false, nil
	case string:
		return unitsContain(list, genre), nil
	}
	return false, errNotArray
}

func (m *Model) libraryTitles(libraryID string) (map[any]bool, error) {
	if !libraryIDPattern.MatchString(libraryID) {
		return nil, api.Fail(400, "Choose a configured library.")
	}
	found := false
	for _, library := range m.media.Libraries().Libraries {
		if library.ID == libraryID {
			found = true
			break
		}
	}
	if !found {
		return nil, api.Fail(404, "Unknown library.")
	}
	return m.idSet("SELECT DISTINCT title_id FROM files WHERE source='library' AND present=1 AND library_id=?", libraryID)
}

func pass(rows []media.Row, keep func(media.Row) (bool, error)) ([]media.Row, error) {
	var out []media.Row
	for _, row := range rows {
		ok, err := keep(row)
		if err != nil {
			return nil, err
		}
		if ok {
			out = append(out, row)
		}
	}
	return out, nil
}

func (m *Model) candidates(filters Filters) ([]*candidate, error) {
	var sourceTitles map[any]bool
	if source := filters["sourceLibrary"]; source != "" {
		if !m.restricted || m.allowed[source] {
			titles, err := m.libraryTitles(source)
			if err != nil {
				return nil, err
			}
			sourceTitles = titles
		} else {
			sourceTitles = map[any]bool{}
		}
	}
	library := filters["library"]
	discovering := library == "missing" || library == "any"
	var libraryTitles map[any]bool
	if library == "true" || discovering {
		var err error
		if libraryTitles, err = m.idSet("SELECT DISTINCT title_id FROM files"); err != nil {
			return nil, err
		}
	}
	progressed, err := m.idSet("SELECT DISTINCT title_id FROM progress WHERE profile_id=?", m.profile.ID)
	if err != nil {
		return nil, err
	}
	requested, err := m.idSet("SELECT title_id FROM interests WHERE profile_id=? AND withdrawn=0", m.profile.ID)
	if err != nil {
		return nil, err
	}
	listed, err := m.idSet("SELECT title_id FROM watchlist WHERE profile_id=?", m.profile.ID)
	if err != nil {
		return nil, err
	}
	favourites, err := m.idSet("SELECT title_id FROM favorites WHERE profile_id=?", m.profile.ID)
	if err != nil {
		return nil, err
	}
	likes, err := m.idSet("SELECT title_id FROM recommendation_feedback WHERE profile_id=? AND signal='like'", m.profile.ID)
	if err != nil {
		return nil, err
	}
	liked := map[any]bool{}
	for id := range favourites {
		liked[id] = true
	}
	for id := range likes {
		liked[id] = true
	}
	columns := "id,name,kind,year,genres,age_rating"
	if filters["q"] != "" {
		columns += ",overview"
	}
	titles, err := m.all("SELECT " + columns + " FROM titles ORDER BY year DESC,name,rowid")
	if err != nil {
		return nil, err
	}
	shown, err := pass(titles, m.Visible)
	if err != nil {
		return nil, err
	}
	if discovering {
		if shown, err = m.oneCardPerIdentity(shown, libraryTitles, requested); err != nil {
			return nil, err
		}
	}
	id := func(row media.Row) any { return js(row, "id") }
	steps := []func(media.Row) (bool, error){
		func(row media.Row) (bool, error) { return sourceTitles == nil || sourceTitles[id(row)], nil },
		func(row media.Row) (bool, error) {
			if libraryTitles == nil || library == "any" {
				return true, nil
			}
			if library == "missing" {
				return !libraryTitles[id(row)], nil
			}
			return libraryTitles[id(row)], nil
		},
		func(row media.Row) (bool, error) {
			q := filters["q"]
			if q == "" {
				return true, nil
			}
			haystack := api.JSString(js(row, "name")) + " " + api.JSString(js(row, "overview"))
			return unitsContain(jsunicode.ToLower(haystack), jsunicode.ToLower(q)), nil
		},
		func(row media.Row) (bool, error) {
			kind := filters["kind"]
			return kind == "" || kind == "all" || js(row, "kind") == any(kind), nil
		},
		func(row media.Row) (bool, error) {
			genre := filters["genre"]
			if genre == "" {
				return true, nil
			}
			genres, err := api.ParseColumn(js(row, "genres"))
			if err != nil {
				return false, err
			}
			return genreMatches(genres, genre)
		},
		func(row media.Row) (bool, error) { return filters["favorite"] != "true" || favourites[id(row)], nil },
		func(row media.Row) (bool, error) { return filters["liked"] != "true" || liked[id(row)], nil },
		func(row media.Row) (bool, error) {
			year := filters["year"]
			return year == "" || js(row, "year") == any(api.Number(year)), nil
		},
	}
	for _, step := range steps {
		if shown, err = pass(shown, step); err != nil {
			return nil, err
		}
	}
	var out []*candidate
	for _, row := range shown {
		genres, err := api.ParseColumn(js(row, "genres"))
		if err != nil {
			return nil, err
		}
		key := id(row)
		out = append(out, &candidate{m: m, row: row, requested: requested[key], inList: listed[key], favourite: favourites[key], liked: liked[key], active: progressed[key] || requested[key], genres: genres})
	}
	if filters["available"] == "true" {
		m.prepareCandidates(out)
		var kept []*candidate
		for _, c := range out {
			ok, err := c.isAvailable()
			if err != nil {
				return nil, err
			}
			if ok {
				kept = append(kept, c)
			}
		}
		out = kept
	}
	if watched := filters["watched"]; watched == "watched" || watched == "unwatched" || watched == "progress" {
		var active []*candidate
		for _, c := range out {
			if c.active {
				active = append(active, c)
			}
		}
		m.prepareCandidates(active)
		var kept []*candidate
		for _, c := range out {
			completed, err := c.completed()
			if err != nil {
				return nil, err
			}
			keep := completed
			switch watched {
			case "unwatched":
				keep = !completed
			case "progress":
				position, err := c.position()
				if err != nil {
					return nil, err
				}
				keep = position > 0 && !completed
			}
			if keep {
				kept = append(kept, c)
			}
		}
		out = kept
	}
	sortCandidates(out, filters["sort"], m.names)
	return out, nil
}

type sortable struct {
	c    *candidate
	year float64
	name sortName
}

func compareSortNames(a, b sortName) int {
	if order := compareUnitSlices(a.key, b.key); order != 0 {
		return order
	}
	return compareUnits(a.name, b.name)
}

func sortCandidates(list []*candidate, mode string, names nameKeys) {
	items := make([]sortable, len(list))
	for i, c := range list {
		items[i] = sortable{c: c, year: api.Number(js(c.row, "year"))}
		if mode != "oldest" {
			items[i].name = names.of(api.JSString(js(c.row, "name")))
		}
	}
	slices.SortStableFunc(items, func(a, b sortable) int {
		var order float64
		switch mode {
		case "name":
			order = float64(compareSortNames(a.name, b.name))
		case "oldest":
			order = a.year - b.year
		default:
			order = b.year - a.year
			if order == 0 || math.IsNaN(order) {
				order = float64(compareSortNames(a.name, b.name))
			}
		}
		switch {
		case order < 0:
			return -1
		case order > 0:
			return 1
		}
		return 0
	})
	for i, item := range items {
		list[i] = item.c
	}
}

func (m *Model) oneCardPerIdentity(rows []media.Row, owned, requested map[any]bool) ([]media.Row, error) {
	parent := map[string]string{}
	for _, row := range rows {
		id := api.JSString(js(row, "id"))
		parent[id] = id
	}
	var root func(string) string
	root = func(id string) string {
		next := parent[id]
		if next == id {
			return id
		}
		return root(next)
	}
	sources := []string{
		`SELECT m.title_id id, m.kind||':'||m.provider_id key FROM title_metadata m
     JOIN titles t ON t.id=m.title_id AND t.kind=m.kind`,
		`SELECT id, kind||':'||CAST(json_extract(external_ids,'$.tmdb') AS TEXT) key FROM titles
     WHERE json_valid(external_ids) AND json_extract(external_ids,'$.tmdb') IS NOT NULL`,
	}
	recorded, err := m.table("metadata_source_identities")
	if err != nil {
		return nil, err
	}
	if recorded {
		sources = append(sources, `SELECT i.title_id id, i.kind||':'||i.provider_id key FROM metadata_source_identities i
           JOIN titles t ON t.id=i.title_id AND t.kind=i.kind
           WHERE i.provider='tmdb' AND NOT (t.id IN (SELECT title_id FROM title_metadata)
  OR (json_valid(t.external_ids) AND json_extract(t.external_ids,'$.tmdb') IS NOT NULL))`)
	}
	var keys []string
	members := map[string][]string{}
	for _, query := range sources {
		identityRows, err := m.all(query)
		if err != nil {
			return nil, err
		}
		for _, row := range identityRows {
			key, id := api.JSString(js(row, "key")), api.JSString(js(row, "id"))
			if _, ok := members[key]; !ok {
				keys = append(keys, key)
			}
			if !slices.Contains(members[key], id) {
				members[key] = append(members[key], id)
			}
		}
	}
	for _, key := range keys {
		var shown []string
		for _, id := range members[key] {
			if _, ok := parent[id]; ok {
				shown = append(shown, id)
			}
		}
		for _, id := range shown[min(1, len(shown)):] {
			parent[root(id)] = root(shown[0])
		}
	}
	type rank struct {
		row       media.Row
		owned     bool
		requested bool
	}
	flag := func(v bool) float64 {
		if v {
			return 1
		}
		return 0
	}
	preferred := func(a, b rank) float64 {
		if d := flag(b.owned) - flag(a.owned); d != 0 {
			return d
		}
		if d := flag(b.requested) - flag(a.requested); d != 0 {
			return d
		}
		yearOf := func(r rank) float64 {
			value := js(r.row, "year")
			if value == nil {
				return 0
			}
			return api.Number(value)
		}
		if d := yearOf(b) - yearOf(a); d != 0 && !math.IsNaN(d) {
			return d
		}
		if d := m.names.compare(api.JSString(js(a.row, "name")), api.JSString(js(b.row, "name"))); d != 0 {
			return float64(d)
		}
		return float64(compareUnits(api.JSString(js(a.row, "id")), api.JSString(js(b.row, "id"))))
	}
	best := map[string]rank{}
	for _, row := range rows {
		r := rank{row: row, owned: owned[js(row, "id")], requested: requested[js(row, "id")]}
		group := root(api.JSString(js(row, "id")))
		current, ok := best[group]
		if !ok || preferred(r, current) < 0 {
			best[group] = r
		}
	}
	kept := map[any]bool{}
	for _, r := range best {
		kept[js(r.row, "id")] = true
	}
	var out []media.Row
	for _, row := range rows {
		if kept[js(row, "id")] {
			out = append(out, row)
		}
	}
	return out, nil
}

func (m *Model) Catalogue(filters Filters) ([]*Title, error) {
	list, err := m.candidates(filters)
	if err != nil {
		return nil, err
	}
	m.prepareCandidates(list)
	out := []*Title{}
	for _, c := range list {
		t, err := c.details()
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, nil
}

func (m *Model) Watchlist() ([]*Title, error) {
	list, err := m.candidates(Filters{})
	if err != nil {
		return nil, err
	}
	var listed []*candidate
	for _, c := range list {
		if c.inList {
			listed = append(listed, c)
		}
	}
	m.prepareCandidates(listed)
	out := []*Title{}
	for _, c := range listed {
		t, err := c.details()
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, nil
}

type Card struct {
	ID             any    `json:"id"`
	Name           any    `json:"name"`
	Kind           any    `json:"kind"`
	Year           any    `json:"year"`
	Genres         any    `json:"genres"`
	Poster         any    `json:"poster"`
	Backdrop       any    `json:"backdrop"`
	Available      bool   `json:"available"`
	Requested      bool   `json:"requested"`
	ResumeProgress any    `json:"resumeProgress"`
	Library        string `json:"library"`
}

type Page struct {
	Items  []Card  `json:"items"`
	Total  int     `json:"total"`
	Offset float64 `json:"offset"`
	Limit  float64 `json:"limit"`
}

func (m *Model) Page(filters Filters, offset, limit int) (*Page, error) {
	list, err := m.candidates(filters)
	if err != nil {
		return nil, err
	}
	page := &Page{Items: []Card{}, Total: len(list), Offset: float64(offset), Limit: float64(limit)}
	end := min(len(list), offset+limit)
	if offset < end {
		m.prepareCandidates(list[offset:end])
	}
	for i := offset; i < end; i++ {
		c := list[i]
		available, err := c.isAvailable()
		if err != nil {
			return nil, err
		}
		action, progress, err := c.playback()
		if err != nil {
			return nil, err
		}
		library, err := m.libraryState(c.row)
		if err != nil {
			return nil, err
		}
		full, err := m.fullRow(c.row)
		if err != nil {
			return nil, err
		}
		card := Card{ID: js(c.row, "id"), Name: js(c.row, "name"), Kind: js(c.row, "kind"), Year: js(c.row, "year"), Genres: c.genres,
			Poster: js(full, "poster"), Backdrop: js(full, "backdrop"), Available: available, Requested: c.requested, Library: library}
		if action == "resume" {
			card.ResumeProgress = progress
		}
		page.Items = append(page.Items, card)
	}
	return page, nil
}

type FacetLibrary struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Kind      string `json:"kind"`
	Available bool   `json:"available"`
}

type Facets struct {
	Genres    []any          `json:"genres"`
	Years     []any          `json:"years"`
	Libraries []FacetLibrary `json:"libraries"`
}

func (m *Model) Facets() (*Facets, error) {
	rows, err := m.all("SELECT id,genres,year,age_rating FROM titles")
	if err != nil {
		return nil, err
	}
	titles, err := pass(rows, m.Visible)
	if err != nil {
		return nil, err
	}
	visible := map[any]bool{}
	for _, t := range titles {
		visible[js(t, "id")] = true
	}
	files, err := m.all("SELECT DISTINCT title_id,library_id FROM files WHERE source='library' AND present=1 AND library_id IS NOT NULL")
	if err != nil {
		return nil, err
	}
	memberships := map[string]bool{}
	for _, f := range files {
		library := api.JSString(js(f, "library_id"))
		if visible[js(f, "title_id")] && (!m.restricted || m.allowed[library]) {
			memberships[library] = true
		}
	}
	facets := &Facets{Genres: []any{}, Years: []any{}, Libraries: []FacetLibrary{}}
	for _, t := range titles {
		parsed, err := api.ParseColumn(js(t, "genres"))
		if err != nil {
			return nil, err
		}
		items := []any{parsed}
		if list, ok := parsed.([]any); ok {
			items = list
		}
		for _, item := range items {
			if !slices.ContainsFunc(facets.Genres, func(seen any) bool { return sameValueZero(seen, item) }) {
				facets.Genres = append(facets.Genres, item)
			}
		}
		year := js(t, "year")
		if truthy(year) && !slices.ContainsFunc(facets.Years, func(seen any) bool { return sameValueZero(seen, year) }) {
			facets.Years = append(facets.Years, year)
		}
	}
	slices.SortStableFunc(facets.Genres, defaultCompare)
	slices.SortStableFunc(facets.Years, func(a, b any) int {
		d := api.Number(b) - api.Number(a)
		switch {
		case d < 0:
			return -1
		case d > 0:
			return 1
		}
		return 0
	})
	for _, library := range m.media.Libraries().Libraries {
		if memberships[library.ID] && library.Problem == "" {
			facets.Libraries = append(facets.Libraries, FacetLibrary{ID: library.ID, Name: library.Name, Kind: library.Kind, Available: library.Online})
		}
	}
	return facets, nil
}

func sameValueZero(a, b any) bool {
	if x, ok := a.(float64); ok {
		if y, ok := b.(float64); ok {
			return x == y || (math.IsNaN(x) && math.IsNaN(y))
		}
	}
	if _, ok := a.(*jsjson.Object); ok {
		return false
	}
	if _, ok := a.([]any); ok {
		return false
	}
	return a == b
}

func defaultCompare(a, b any) int {
	if a == nil && b == nil {
		return 0
	}
	return compareUnits(jsString(a), jsString(b))
}

func jsString(value any) string {
	switch v := value.(type) {
	case []any:
		parts := make([]string, len(v))
		for i, item := range v {
			if item != nil {
				parts[i] = jsString(item)
			}
		}
		return strings.Join(parts, ",")
	case *jsjson.Object:
		return "[object Object]"
	}
	return api.JSString(value)
}

func (m *Model) TitleByID(titleID string) (*Title, error) {
	row, err := m.visibleTitle(titleID)
	if err != nil {
		return nil, err
	}
	return m.Title(row)
}

func (m *Model) visibleTitle(titleID string) (media.Row, error) {
	row, err := m.one("SELECT * FROM titles WHERE id=?", titleID)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, api.Fail(404, api.MessageTitleUnavailable)
	}
	shown, err := m.Visible(row)
	if err != nil {
		return nil, err
	}
	if !shown {
		return nil, api.Fail(404, api.MessageTitleUnavailable)
	}
	return row, nil
}

func (m *Model) Administrator() (bool, error) {
	if !m.profile.IsManager || m.profile.AccountID == "demo-household" {
		return false, nil
	}
	row, err := m.one("SELECT is_admin FROM accounts WHERE id=?", m.profile.AccountID)
	return truthy(js(row, "is_admin")), err
}
