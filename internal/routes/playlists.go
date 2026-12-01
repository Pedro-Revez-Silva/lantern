package routes

import (
	"math"
	"regexp"
	"slices"

	"lantern/internal/api"
	"lantern/internal/catalogue"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
)

var playlistTables = append([]store.Table{
	{Name: "playlists", Columns: []string{"id", "profile_id", "name", "description", "revision", "created_at", "updated_at"}},
	{Name: "playlist_entries", Columns: []string{"id", "playlist_id", "position", "title_id", "episode_id", "added_at"}},
}, catalogueTables...)

const (
	playlistsPerProfile  = 200
	entriesPerPlaylist   = 1000
	messagePlaylistGone  = "This playlist is not available."
	messagePlaylistMoved = "This playlist changed since you opened it. Refresh and try again."
	messageEntryGone     = "This playlist entry is not available."
	messageEntryKind     = "Choose a film or a single episode for this playlist."
	messageEntryPlace    = "Choose a different place for this entry."
)

var (
	playlistPath      = regexp.MustCompile(`^playlists/[a-f0-9]{32}$`)
	playlistDelete    = regexp.MustCompile(`^playlists/[a-f0-9]{32}/delete$`)
	playlistEntries   = regexp.MustCompile(`^playlists/[a-f0-9]{32}/entries$`)
	playlistEntryMove = regexp.MustCompile(`^playlists/[a-f0-9]{32}/entries/[a-f0-9]{32}/(remove|move)$`)
	playlistID        = regexp.MustCompile(`^[a-f0-9]{32}$`)
	revisionField     = api.Field{Name: "revision", Check: api.Integer(1, 1<<53-1)}
	playlistText      = []api.Field{
		{Name: "name", Check: api.Text(api.Trim, api.Length(1, 100))},
		{Name: "description", Check: api.Text(api.Trim, api.Length(0, 1000)), Optional: true},
	}
	playlistEdit   = append(append([]api.Field{}, playlistText...), revisionField)
	playlistAppend = []api.Field{
		{Name: "titleId", Check: api.Text(api.Length(1, 200))},
		{Name: "episodeId", Check: api.Nullable(api.Text(api.Length(1, 200))), Optional: true},
		revisionField,
	}
	playlistMove = []api.Field{{Name: "before", Check: api.Nullable(api.Text(api.Matches(playlistID)))}, revisionField}
)

type playlistSummary struct {
	ID          any `json:"id"`
	Name        any `json:"name"`
	Description any `json:"description"`
	Count       int `json:"count"`
	Revision    any `json:"revision"`
	UpdatedAt   any `json:"updatedAt"`
}

type playlistTitle struct {
	ID        any  `json:"id"`
	Name      any  `json:"name"`
	Kind      any  `json:"kind"`
	Year      any  `json:"year"`
	AgeRating any  `json:"ageRating"`
	Poster    any  `json:"poster"`
	Backdrop  any  `json:"backdrop"`
	Available bool `json:"available"`
}

type playlistEpisode struct {
	ID        any  `json:"id"`
	Name      any  `json:"name"`
	Season    any  `json:"season"`
	Number    any  `json:"number"`
	Available bool `json:"available"`
}

type playlistEntry struct {
	ID       any              `json:"id"`
	Position int              `json:"position"`
	Title    playlistTitle    `json:"title"`
	Episode  *playlistEpisode `json:"episode"`
}

type playlistBody struct {
	ID          any             `json:"id"`
	Name        any             `json:"name"`
	Description any             `json:"description"`
	Count       int             `json:"count"`
	Revision    any             `json:"revision"`
	UpdatedAt   any             `json:"updatedAt"`
	Entries     []playlistEntry `json:"entries"`
}

type deleted struct {
	Deleted bool `json:"deleted"`
}

type playlistRoutes struct {
	media media.Options
}

func (p playlistRoutes) routes(env nodeenv.Options) []api.Route {
	withheld := catalogueWithheld(env)
	route := func(method, path string, where func(string) bool, handle func(*api.Request) (api.Response, error)) api.Route {
		return api.Route{Group: "playlists", Method: method, Path: path, Where: where, Tables: playlistTables, Withheld: withheld, Handle: handle, FallbackOnError: catalogue.ErrUnprovenDate}
	}
	return []api.Route{
		route("GET", "playlists", nil, p.list),
		route("POST", "playlists", nil, p.create),
		route("GET", "playlists/:playlist", playlistPath.MatchString, p.details),
		route("POST", "playlists/:playlist", playlistPath.MatchString, p.edit),
		route("POST", "playlists/:playlist/delete", playlistDelete.MatchString, p.remove),
		route("POST", "playlists/:playlist/entries", playlistEntries.MatchString, p.append),
		route("POST", "playlists/:playlist/entries/:entry/:action", playlistEntryMove.MatchString, p.entry),
	}
}

type target struct {
	titleID   string
	episodeID any
}

type visibility int

const (
	entryVisible visibility = iota
	entryHidden
	entryMissing
)

type playlistView struct {
	s        *api.Scope
	m        *catalogue.Model
	titles   map[string]media.Row
	episodes map[string]media.Row
	files    map[string][]media.Row
	loaded   map[string]bool
}

func newPlaylistView(s *api.Scope, m *catalogue.Model) *playlistView {
	return &playlistView{s: s, m: m, titles: map[string]media.Row{}, episodes: map[string]media.Row{}, files: map[string][]media.Row{}, loaded: map[string]bool{}}
}

func (v *playlistView) load(targets []target) error {
	var titleIDs, episodeIDs []string
	for _, t := range targets {
		if !v.loaded["t:"+t.titleID] {
			v.loaded["t:"+t.titleID] = true
			titleIDs = append(titleIDs, t.titleID)
		}
		if episode, ok := t.episodeID.(string); ok && !v.loaded["e:"+episode] {
			v.loaded["e:"+episode] = true
			episodeIDs = append(episodeIDs, episode)
		}
	}
	if len(titleIDs) > 0 {
		rows, err := v.byIDs("SELECT * FROM titles WHERE id IN (SELECT value FROM json_each(?))", titleIDs)
		if err != nil {
			return err
		}
		for _, row := range rows {
			id, _ := row["id"].Text()
			v.titles[id] = row
		}
	}
	if len(episodeIDs) > 0 {
		rows, err := v.byIDs("SELECT id,title_id FROM episodes WHERE id IN (SELECT value FROM json_each(?))", episodeIDs)
		if err != nil {
			return err
		}
		for _, row := range rows {
			id, _ := row["id"].Text()
			v.episodes[id] = row
		}
		if restricted, _ := v.m.Restricted(); restricted {
			files, err := v.byIDs("SELECT episode_id,library_id FROM files WHERE episode_id IN (SELECT value FROM json_each(?))", episodeIDs)
			if err != nil {
				return err
			}
			for _, row := range files {
				id, _ := row["episode_id"].Text()
				v.files[id] = append(v.files[id], row)
			}
		}
	}
	return nil
}

func (v *playlistView) byIDs(query string, ids []string) ([]media.Row, error) {
	encoded, err := jsjson.Marshal(ids)
	if err != nil {
		return nil, err
	}
	return v.m.Rows(query, string(encoded))
}

func (v *playlistView) visibility(t target) (visibility, error) {
	if err := v.load([]target{t}); err != nil {
		return 0, err
	}
	title, found := v.titles[t.titleID]
	if !found {
		return entryMissing, nil
	}
	kind := title["kind"].JS()
	episodeID, isEpisode := t.episodeID.(string)
	if t.episodeID == nil {
		if kind != any("movie") {
			return entryMissing, nil
		}
	} else {
		episode, found := v.episodes[episodeID]
		if !isEpisode || !found || !same(episode["title_id"].JS(), title["id"].JS()) || kind != any("series") {
			return entryMissing, nil
		}
	}
	shown, err := v.m.Visible(title)
	if err != nil {
		return 0, err
	}
	if !shown {
		return entryHidden, nil
	}
	if isEpisode && v.episodeHidden(episodeID) {
		return entryHidden, nil
	}
	return entryVisible, nil
}

func (v *playlistView) episodeHidden(episodeID string) bool {
	restricted, allowed := v.m.Restricted()
	if !restricted {
		return false
	}
	files := v.files[episodeID]
	if len(files) == 0 {
		return false
	}
	for _, f := range files {
		if library, ok := f["library_id"].Text(); ok && slices.Contains(allowed, library) {
			return false
		}
	}
	return true
}

func same(a, b any) bool {
	if _, blob := a.(jsjson.Uint8Array); blob {
		return false
	}
	return a == b
}

func entryTarget(row media.Row) target {
	id, _ := row["title_id"].Text()
	return target{titleID: id, episodeID: row["episode_id"].JS()}
}

func (v *playlistView) visibleEntries(entries []media.Row) ([]media.Row, error) {
	targets := make([]target, len(entries))
	for i, row := range entries {
		targets[i] = entryTarget(row)
	}
	if err := v.load(targets); err != nil {
		return nil, err
	}
	var kept []media.Row
	for i, row := range entries {
		state, err := v.visibility(targets[i])
		if err != nil {
			return nil, err
		}
		if state == entryVisible {
			kept = append(kept, row)
		}
	}
	return kept, nil
}

func ownedPlaylist(m *catalogue.Model, profileID, id string) (media.Row, error) {
	rows, err := m.Rows("SELECT * FROM playlists WHERE id=? AND profile_id=?", id, profileID)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, api.Fail(404, messagePlaylistGone)
	}
	return rows[0], nil
}

func (v *playlistView) detailsRows(id string) ([]media.Row, []media.Row, error) {
	entries, err := v.m.Rows("SELECT * FROM playlist_entries WHERE playlist_id=? ORDER BY position,rowid", id)
	if err != nil {
		return nil, nil, err
	}
	shown, err := v.visibleEntries(entries)
	if err != nil {
		return nil, nil, err
	}
	var titleRows []media.Row
	seen := map[string]bool{}
	for _, entry := range shown {
		titleID := entryTarget(entry).titleID
		if !seen[titleID] {
			seen[titleID] = true
			titleRows = append(titleRows, v.titles[titleID])
		}
	}
	return shown, titleRows, nil
}

func (v *playlistView) details(profileID, id string) (*playlistBody, error) {
	row, err := ownedPlaylist(v.m, profileID, id)
	if err != nil {
		return nil, err
	}
	shown, titleRows, err := v.detailsRows(id)
	if err != nil {
		return nil, err
	}
	titles, err := v.m.TitlesOf(titleRows)
	if err != nil {
		return nil, err
	}
	byID := map[string]*catalogue.Title{}
	for i, row := range titleRows {
		id, _ := row["id"].Text()
		byID[id] = titles[i]
	}
	body := &playlistBody{ID: row["id"].JS(), Name: row["name"].JS(), Description: row["description"].JS(), Revision: row["revision"].JS(), UpdatedAt: row["updated_at"].JS(), Entries: []playlistEntry{}}
	for i, entry := range shown {
		title := byID[entryTarget(entry).titleID]
		var episode *catalogue.Episode
		episodeID := entry["episode_id"].JS()
		if truthy(episodeID) {
			for j := range title.Episodes {
				if same(title.Episodes[j].ID, episodeID) {
					episode = &title.Episodes[j]
					break
				}
			}
		}
		available := title.Available
		if truthy(episodeID) {
			available = episode != nil && episode.Playable != nil
		}
		item := playlistEntry{ID: entry["id"].JS(), Position: i + 1, Title: playlistTitle{ID: title.ID, Name: title.Name, Kind: title.Kind, Year: title.Year, AgeRating: title.AgeRating, Poster: title.Poster, Backdrop: title.Backdrop, Available: available}}
		if episode != nil {
			item.Episode = &playlistEpisode{ID: episode.ID, Name: episode.Name, Season: episode.Season, Number: episode.Number, Available: episode.Playable != nil}
		}
		body.Entries = append(body.Entries, item)
	}
	body.Count = len(body.Entries)
	return body, nil
}

func truthy(value any) bool {
	switch v := value.(type) {
	case nil:
		return false
	case bool:
		return v
	case float64:
		return v != 0 && !math.IsNaN(v)
	case string:
		return v != ""
	}
	return true
}

func private(body any, status int) api.Response {
	return api.Response{Status: status, Body: body, CacheControl: "private, no-store"}
}

func (p playlistRoutes) read(r *api.Request, work func(*playlistView) (any, error)) (api.Response, error) {
	var out any
	err := r.Read(func(s *api.Scope) error {
		m, err := catalogue.NewModel(s, p.media)
		if err != nil {
			return err
		}
		out, err = work(newPlaylistView(s, m))
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return private(out, 200), nil
}

func (p playlistRoutes) list(r *api.Request) (api.Response, error) {
	return p.read(r, func(v *playlistView) (any, error) {
		rows, err := v.m.Rows("SELECT * FROM playlists WHERE profile_id=? ORDER BY updated_at DESC,id DESC LIMIT ?", v.s.Profile.ID, playlistsPerProfile)
		if err != nil {
			return nil, err
		}
		ids := make([]string, 0, len(rows))
		for _, row := range rows {
			id, _ := row["id"].Text()
			ids = append(ids, id)
		}
		entries, err := v.byIDs("SELECT * FROM playlist_entries WHERE playlist_id IN (SELECT value FROM json_each(?)) ORDER BY position,rowid", ids)
		if err != nil {
			return nil, err
		}
		shown, err := v.visibleEntries(entries)
		if err != nil {
			return nil, err
		}
		counts := map[string]int{}
		for _, entry := range shown {
			id, _ := entry["playlist_id"].Text()
			counts[id]++
		}
		out := []playlistSummary{}
		for _, row := range rows {
			id, _ := row["id"].Text()
			out = append(out, playlistSummary{ID: row["id"].JS(), Name: row["name"].JS(), Description: row["description"].JS(), Count: counts[id], Revision: row["revision"].JS(), UpdatedAt: row["updated_at"].JS()})
		}
		return out, nil
	})
}

func (p playlistRoutes) details(r *api.Request) (api.Response, error) {
	return p.read(r, func(v *playlistView) (any, error) {
		return v.details(v.s.Profile.ID, r.Param("playlist"))
	})
}

func (p playlistRoutes) write(r *api.Request, spec []api.Field, status int, work func(*api.Writing, *playlistView, fields) (any, error)) (api.Response, error) {
	body, err := r.ReadJSON()
	if err != nil {
		return api.Response{}, err
	}
	var out any
	err = r.Write(func(w *api.Writing) error {
		input, err := api.StrictShape(body, spec...)
		if err != nil {
			return err
		}
		m, err := catalogue.NewModel(&w.Scope, p.media)
		if err != nil {
			return err
		}
		out, err = work(w, newPlaylistView(&w.Scope, m), fields{input})
		if id, needsDetails := out.(playlistDetailsAfter); err == nil && needsDetails {
			_, titles, err := newPlaylistView(&w.Scope, m).detailsRows(string(id))
			if err != nil {
				return err
			}
			return m.CheckMetadataDates(titles)
		}
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if id, built := out.(playlistDetailsAfter); built {
		err = r.Read(func(s *api.Scope) error {
			m, err := catalogue.NewModel(s, p.media)
			if err != nil {
				return err
			}
			out, err = newPlaylistView(s, m).details(s.Profile.ID, string(id))
			return committedMetadataError(err)
		})
		if err != nil {
			return api.Response{}, err
		}
	}
	return private(out, status), nil
}

type playlistDetailsAfter string

func currentPlaylist(w *api.Writing, v *playlistView, id string, input fields) (media.Row, error) {
	row, err := ownedPlaylist(v.m, w.Profile.ID, id)
	if err != nil {
		return nil, err
	}
	if row["revision"].JS() != input.value("revision") {
		return nil, api.Fail(409, messagePlaylistMoved)
	}
	return row, nil
}

func touchPlaylist(w *api.Writing, id string, now int64) error {
	_, err := w.Exec("UPDATE playlists SET revision=revision+1,updated_at=? WHERE id=?", now, id)
	return err
}

func optionalText(input fields, name string) string {
	if !input.present(name) {
		return ""
	}
	return input.text(name)
}

func (p playlistRoutes) create(r *api.Request) (api.Response, error) {
	return p.write(r, playlistText, 201, func(w *api.Writing, v *playlistView, input fields) (any, error) {
		var count float64
		if err := w.QueryRow("SELECT COUNT(*) n FROM playlists WHERE profile_id=?", w.Profile.ID).Scan(&count); err != nil {
			return nil, err
		}
		if count >= playlistsPerProfile {
			return nil, api.Fail(409, "This profile has reached its 200 playlist limit.")
		}
		id, now := newID(), w.Now()
		if _, err := w.Exec("INSERT INTO playlists (id,profile_id,name,description,revision,created_at,updated_at) VALUES (?,?,?,?,1,?,?)", id, w.Profile.ID, input.text("name"), optionalText(input, "description"), now, now); err != nil {
			return nil, err
		}
		return playlistDetailsAfter(id), nil
	})
}

func (p playlistRoutes) edit(r *api.Request) (api.Response, error) {
	id := r.Param("playlist")
	return p.write(r, playlistEdit, 200, func(w *api.Writing, v *playlistView, input fields) (any, error) {
		if _, err := currentPlaylist(w, v, id, input); err != nil {
			return nil, err
		}
		if _, err := w.Exec("UPDATE playlists SET name=?,description=?,revision=revision+1,updated_at=? WHERE id=?", input.text("name"), optionalText(input, "description"), w.Now(), id); err != nil {
			return nil, err
		}
		return playlistDetailsAfter(id), nil
	})
}

func (p playlistRoutes) remove(r *api.Request) (api.Response, error) {
	id := r.Param("playlist")
	return p.write(r, []api.Field{revisionField}, 200, func(w *api.Writing, v *playlistView, input fields) (any, error) {
		if _, err := currentPlaylist(w, v, id, input); err != nil {
			return nil, err
		}
		if _, err := w.Exec("DELETE FROM playlist_entries WHERE playlist_id=?", id); err != nil {
			return nil, err
		}
		if _, err := w.Exec("DELETE FROM playlists WHERE id=?", id); err != nil {
			return nil, err
		}
		return deleted{Deleted: true}, nil
	})
}

func (p playlistRoutes) append(r *api.Request) (api.Response, error) {
	id := r.Param("playlist")
	return p.write(r, playlistAppend, 200, func(w *api.Writing, v *playlistView, input fields) (any, error) {
		if _, err := currentPlaylist(w, v, id, input); err != nil {
			return nil, err
		}
		episode := input.value("episodeId")
		state, err := v.visibility(target{titleID: input.text("titleId"), episodeID: episode})
		if err != nil {
			return nil, err
		}
		if state != entryVisible {
			if state == entryMissing && episode == nil {
				return nil, api.Fail(404, messageEntryKind)
			}
			return nil, api.Fail(404, api.MessageTitleUnavailable)
		}
		var count, position float64
		if err := w.QueryRow("SELECT COUNT(*) n FROM playlist_entries WHERE playlist_id=?", id).Scan(&count); err != nil {
			return nil, err
		}
		if count >= entriesPerPlaylist {
			return nil, api.Fail(409, "This playlist has reached its 1000 entry limit.")
		}
		if err := w.QueryRow("SELECT COALESCE(MAX(position),0) n FROM playlist_entries WHERE playlist_id=?", id).Scan(&position); err != nil {
			return nil, err
		}
		now := w.Now()
		if _, err := w.Exec("INSERT INTO playlist_entries (id,playlist_id,position,title_id,episode_id,added_at) VALUES (?,?,?,?,?,?)", newID(), id, position+1, input.text("titleId"), episode, now); err != nil {
			return nil, err
		}
		if err := touchPlaylist(w, id, now); err != nil {
			return nil, err
		}
		return playlistDetailsAfter(id), nil
	})
}

func (v *playlistView) visibleEntry(playlistID, entryID string) error {
	rows, err := v.m.Rows("SELECT * FROM playlist_entries WHERE id=? AND playlist_id=?", entryID, playlistID)
	if err != nil {
		return err
	}
	if len(rows) == 0 {
		return api.Fail(404, messageEntryGone)
	}
	state, err := v.visibility(entryTarget(rows[0]))
	if err != nil {
		return err
	}
	if state != entryVisible {
		return api.Fail(404, messageEntryGone)
	}
	return nil
}

func (p playlistRoutes) entry(r *api.Request) (api.Response, error) {
	id, entryID := r.Param("playlist"), r.Param("entry")
	if r.Param("action") == "remove" {
		return p.write(r, []api.Field{revisionField}, 200, func(w *api.Writing, v *playlistView, input fields) (any, error) {
			if _, err := currentPlaylist(w, v, id, input); err != nil {
				return nil, err
			}
			if err := v.visibleEntry(id, entryID); err != nil {
				return nil, err
			}
			if _, err := w.Exec("DELETE FROM playlist_entries WHERE id=?", entryID); err != nil {
				return nil, err
			}
			if err := touchPlaylist(w, id, w.Now()); err != nil {
				return nil, err
			}
			return playlistDetailsAfter(id), nil
		})
	}
	return p.write(r, playlistMove, 200, func(w *api.Writing, v *playlistView, input fields) (any, error) {
		if _, err := currentPlaylist(w, v, id, input); err != nil {
			return nil, err
		}
		if err := v.visibleEntry(id, entryID); err != nil {
			return nil, err
		}
		before, _ := input.value("before").(string)
		if before == entryID {
			return nil, api.Fail(400, messageEntryPlace)
		}
		if before != "" {
			if err := v.visibleEntry(id, before); err != nil {
				return nil, err
			}
		}
		rows, err := v.m.Rows("SELECT id FROM playlist_entries WHERE playlist_id=? ORDER BY position,rowid", id)
		if err != nil {
			return nil, err
		}
		var order []string
		for _, row := range rows {
			if value, _ := row["id"].Text(); value != entryID {
				order = append(order, value)
			}
		}
		at := len(order)
		if before != "" {
			at = slices.Index(order, before)
		}
		order = slices.Insert(order, at, entryID)
		for i, value := range order {
			if _, err := w.Exec("UPDATE playlist_entries SET position=? WHERE id=?", i+1, value); err != nil {
				return nil, err
			}
		}
		if err := touchPlaylist(w, id, w.Now()); err != nil {
			return nil, err
		}
		return playlistDetailsAfter(id), nil
	})
}
