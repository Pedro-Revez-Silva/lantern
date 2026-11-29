package routes

import (
	"net/http"
	"regexp"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/store"
)

const numberingGroup = "episode-numbering"

const (
	numberingSourceMissing  = "This series source is unavailable."
	numberingEpisodeMissing = "Choose an existing native episode of this series."
)

var numberingTables = []store.Table{
	{Name: "titles", Columns: []string{"id", "name", "kind", "age_rating"}},
	{Name: "episodes", Columns: []string{"id", "title_id", "season", "number", "name"}},
	{Name: "series_sources", Columns: []string{"id", "title_id", "kind", "indexer_id", "release_group", "name", "mode", "evidence", "revision", "actor_id", "updated_at"}},
	{Name: "series_source_seasons", Columns: []string{"source_id", "season", "episode_count", "evidence"}},
	{Name: "episode_aliases", Columns: []string{"source_id", "season", "number", "episode_id", "evidence"}},
	{Name: "series_matching_audit", Columns: []string{"id", "title_id", "source_id", "actor_id", "action", "details", "created_at"}},
	{Name: "episode_coordinate_aliases", Columns: []string{"source_id", "scheme", "coordinate", "episode_id", "evidence", "change_id", "actor_id", "updated_at"}},
	{Name: "episode_coordinate_changes", Columns: []string{"id", "title_id", "source_id", "scheme", "coordinate", "from_state", "from_episode_id", "to_state", "to_episode_id", "base_revision", "revision", "actor_id", "actor_account_id", "preview_id", "evidence", "at"}},
	{Name: "episode_coordinate_previews", Columns: []string{"id", "digest", "profile_id", "account_id", "title_id", "source_id", "source_revision", "scheme", "coordinate", "from_state", "from_episode_id", "to_episode_id", "to_season", "to_number", "evidence", "created_at", "expires_at", "confirmed_at", "change_id"}},
	{Name: "file_episode_coordinates", Columns: []string{"source_id", "scheme", "coordinate"}},
	{Name: "files", Columns: []string{"episode_id", "present"}},
	{Name: "download_jobs", Columns: []string{"title_id", "state"}},
}

func numberingRoutes() []api.Route {
	const base = "series/:title/matching"
	return []api.Route{
		{Group: numberingGroup, Method: http.MethodGet, Path: base, Tables: numberingTables, NotReady: "Episode numbering awaits independent review", Handle: readNumbering},
		{Group: numberingGroup, Method: http.MethodPost, Path: base + "/sources", Handle: editNumberingRule("source-rule")},
		{Group: numberingGroup, Method: http.MethodPost, Path: base + "/aliases", Handle: editNumberingRule("episode-alias")},
		{Group: numberingGroup, Method: http.MethodPost, Path: base + "/seasons", Handle: editNumberingRule("source-season")},
		{Group: numberingGroup, MatchPath: coordinatePreflight, ClaimOpen: serveCoordinatePreflight},
		{Group: numberingGroup, Method: "*", Path: base + "/coordinates/*", Handle: reviewNumberingCoordinate},
	}
}

func numberingTitle(s *api.Scope, id string) (api.Title, error) {
	title, err := s.TitleRow(id)
	if err != nil {
		return api.Title{}, err
	}
	var kind store.Value
	if err := s.QueryRow("SELECT kind FROM titles WHERE id=?", title.ID).Scan(&kind); err != nil {
		return api.Title{}, err
	}
	if kind.JS() != "series" {
		return api.Title{}, api.Fail(400, "Episode numbering belongs to a series.")
	}
	return title, nil
}

func readNumbering(r *api.Request) (api.Response, error) {
	var response any
	err := r.Read(func(s *api.Scope) error {
		if err := s.RequireAcquisitionAdministrator(); err != nil {
			return err
		}
		title, err := numberingTitle(s, r.Param("title"))
		if err != nil {
			return err
		}
		response, err = numberingContext(s, title.ID)
		return err
	})
	return api.JSON(response), err
}

func numberingContext(s *api.Scope, titleID string) (any, error) {
	rows, err := scanAll(s, "SELECT * FROM series_sources WHERE title_id=? ORDER BY kind,indexer_id,release_group", titleID)
	if err != nil {
		return nil, err
	}
	sources := make([]*jsjson.Object, 0, len(rows))
	for _, row := range rows {
		id := row["id"].JS()
		aliases, err := numberingRows(s, "season number episodeId evidence", "SELECT season,number,episode_id episodeId,evidence FROM episode_aliases WHERE source_id=? ORDER BY season,number", id)
		if err != nil {
			return nil, err
		}
		seasons, err := numberingRows(s, "season episodeCount evidence", "SELECT season,episode_count episodeCount,evidence FROM series_source_seasons WHERE source_id=? ORDER BY season", id)
		if err != nil {
			return nil, err
		}
		coordinates, err := numberingRows(s, "kind value episodeId evidence updatedAt", `SELECT scheme kind,coordinate value,episode_id episodeId,evidence,updated_at updatedAt FROM episode_coordinate_aliases WHERE source_id=?
			ORDER BY scheme, CASE WHEN scheme='absolute' THEN CAST(coordinate AS INTEGER) END, coordinate LIMIT 500`, id)
		if err != nil {
			return nil, err
		}
		source := jsjson.NewObject()
		for _, field := range []struct{ key, column string }{
			{"id", "id"}, {"kind", "kind"}, {"indexerId", "indexer_id"}, {"group", "release_group"},
			{"name", "name"}, {"mode", "mode"}, {"evidence", "evidence"}, {"revision", "revision"},
		} {
			source.Set(field.key, row[field.column].JS())
		}
		source.Set("aliases", aliases)
		source.Set("seasons", seasons)
		source.Set("coordinates", coordinates)
		sources = append(sources, source)
	}
	audit, err := numberingRows(s, "action details createdAt", "SELECT action,details,created_at createdAt FROM series_matching_audit WHERE title_id=? ORDER BY rowid DESC LIMIT 30", titleID)
	if err != nil {
		return nil, err
	}
	history, err := coordinateHistory(s, titleID)
	if err != nil {
		return nil, err
	}
	return struct {
		Sources []*jsjson.Object         `json:"sources"`
		Audit   []*jsjson.Object         `json:"audit"`
		History []coordinateHistoryEntry `json:"coordinateHistory"`
	}{sources, audit, history}, nil
}

func numberingRows(s *api.Scope, fields, query string, args ...any) ([]*jsjson.Object, error) {
	rows, err := scanAll(s, query, args...)
	if err != nil {
		return nil, err
	}
	result := make([]*jsjson.Object, 0, len(rows))
	for _, row := range rows {
		value := jsjson.NewObject()
		for key := range strings.FieldsSeq(fields) {
			value.Set(key, row[key].JS())
		}
		result = append(result, value)
	}
	return result, nil
}

var releaseGroupPattern = regexp.MustCompile(`^(?:[A-Za-z][A-Za-z0-9-]{0,39})?$`)
var numberingEvidence = api.Field{Name: "evidence", Check: api.Text(api.Trim, api.Length(5, 2000))}

func parseNumberingRule(r *api.Request, action string) (*jsjson.Object, error) {
	raw, err := r.ReadJSON()
	if err != nil {
		return nil, err
	}
	if action == "source-rule" {
		if object, ok := raw.(*jsjson.Object); ok {
			if _, has := object.Get("group"); !has {
				object.Set("group", "")
			}
		}
		return api.Shape(raw, api.Field{Name: "kind", Check: api.OneOf("library", "prowlarr")},
			api.Field{Name: "indexerId", Check: api.Integer(0, 2147483647)}, api.Field{Name: "group", Check: api.Text(api.Length(0, 40), api.Matches(releaseGroupPattern))},
			api.Field{Name: "name", Check: api.Text(api.Trim, api.Length(1, 80))},
			api.Field{Name: "mode", Check: api.OneOf("review", "native", "aliases")}, numberingEvidence)
	}
	source := api.Field{Name: "sourceId", Check: api.Text(api.Length(0, 100))}
	season := api.Field{Name: "season", Check: api.Integer(0, 1000)}
	if action == "episode-alias" {
		return api.Shape(raw, source, season, api.Field{Name: "number", Check: api.Integer(0, 9999)},
			api.Field{Name: "episodeId", Check: api.Nullable(api.Text(api.Length(0, 100)))}, numberingEvidence)
	}
	return api.Shape(raw, source, season, api.Field{Name: "episodeCount", Check: api.Integer(1, 500)}, numberingEvidence)
}

func editNumberingRule(action string) api.Handler {
	return func(r *api.Request) (api.Response, error) {
		titleID := r.Param("title")
		if err := r.Read(func(s *api.Scope) error {
			if err := s.RequireAcquisitionAdministrator(); err != nil {
				return err
			}
			_, err := numberingTitle(s, titleID)
			return err
		}); err != nil {
			return api.Response{}, err
		}
		input, err := parseNumberingRule(r, action)
		if err != nil {
			return api.Response{}, err
		}
		if err := r.Write(func(w *api.Writing) error {
			if err := w.RequireAcquisitionAdministrator(); err != nil {
				return err
			}
			title, err := numberingTitle(&w.Scope, titleID)
			if err != nil {
				return err
			}
			if action == "source-rule" {
				return saveNumberingSource(w, title.ID, input)
			}
			return saveNumberingMapping(w, title.ID, action, input)
		}); err != nil {
			return api.Response{}, err
		}
		return readNumbering(r)
	}
}

func numberingValue(object *jsjson.Object, field string) any {
	value, _ := object.Get(field)
	return value
}

func numberingPrevious(row media.Row, keys string) any {
	if row == nil {
		return nil
	}
	result := jsjson.NewObject()
	for key := range strings.FieldsSeq(keys) {
		result.Set(key, row[key].JS())
	}
	return result
}

func recordNumberingRule(w *api.Writing, titleID string, sourceID any, action string, previous, current any, revision string) error {
	details, err := jsjson.Marshal(struct {
		Previous any    `json:"previous"`
		Current  any    `json:"current"`
		Revision string `json:"revision"`
	}{previous, current, revision})
	if err != nil {
		return err
	}
	_, err = w.Exec("INSERT INTO series_matching_audit (id,title_id,source_id,actor_id,action,details) VALUES (?,?,?,?,?,?)",
		newID(), titleID, sourceID, w.Profile.ID, action, string(details))
	return err
}

func saveNumberingSource(w *api.Writing, titleID string, input *jsjson.Object) error {
	kind := numberingValue(input, "kind")
	indexer := numberingValue(input, "indexerId").(float64)
	group := strings.ToLower(numberingValue(input, "group").(string))
	if kind == "library" {
		indexer = 0
	} else if indexer < 1 {
		return api.Fail(400, "Choose a Prowlarr indexer ID.")
	}
	previous, err := firstRow(w, "SELECT * FROM series_sources WHERE title_id=? AND kind=? AND indexer_id=? AND release_group=?", titleID, kind, indexer, group)
	if err != nil {
		return err
	}
	var sourceID any = newID()
	if previous != nil {
		sourceID = previous["id"].JS()
	}
	revision := newID()
	_, err = w.Exec(`INSERT INTO series_sources (id,title_id,kind,indexer_id,release_group,name,mode,evidence,revision,actor_id) VALUES (?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(title_id,kind,indexer_id,release_group) DO UPDATE SET name=excluded.name,mode=excluded.mode,evidence=excluded.evidence,revision=excluded.revision,actor_id=excluded.actor_id,updated_at=CURRENT_TIMESTAMP`,
		sourceID, titleID, kind, indexer, group, numberingValue(input, "name"), numberingValue(input, "mode"), numberingValue(input, "evidence"), revision, w.Profile.ID)
	if err != nil {
		return err
	}
	return recordNumberingRule(w, titleID, sourceID, "source-rule", numberingPrevious(previous, "id title_id kind indexer_id release_group name mode evidence revision actor_id updated_at"), input, revision)
}

func saveNumberingMapping(w *api.Writing, titleID, action string, input *jsjson.Object) error {
	sourceID := numberingValue(input, "sourceId")
	source, err := firstRow(w, "SELECT id FROM series_sources WHERE title_id=? AND id=?", titleID, sourceID)
	if err != nil {
		return err
	}
	if source == nil {
		return api.Fail(404, numberingSourceMissing)
	}
	var previous any
	if action == "episode-alias" {
		previous, err = saveNumberingAlias(w, titleID, input)
	} else {
		season := numberingValue(input, "season")
		row, readErr := firstRow(w, "SELECT * FROM series_source_seasons WHERE source_id=? AND season=?", sourceID, season)
		if readErr != nil {
			return readErr
		}
		previous = numberingPrevious(row, "source_id season episode_count evidence")
		_, err = w.Exec("INSERT INTO series_source_seasons VALUES (?,?,?,?) ON CONFLICT(source_id,season) DO UPDATE SET episode_count=excluded.episode_count,evidence=excluded.evidence",
			sourceID, season, numberingValue(input, "episodeCount"), numberingValue(input, "evidence"))
	}
	if err != nil {
		return err
	}
	revision := newID()
	if _, err := w.Exec("UPDATE series_sources SET revision=?,actor_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?", revision, w.Profile.ID, sourceID); err != nil {
		return err
	}
	return recordNumberingRule(w, titleID, sourceID, action, previous, input, revision)
}

func saveNumberingAlias(w *api.Writing, titleID string, input *jsjson.Object) (any, error) {
	sourceID, season := numberingValue(input, "sourceId"), numberingValue(input, "season")
	number, episodeID := numberingValue(input, "number"), numberingValue(input, "episodeId")
	if episodeID != nil && episodeID != "" {
		target, err := numberingEpisode(&w.Scope, titleID, episodeID)
		if err != nil {
			return nil, err
		}
		if target == nil {
			return nil, api.Fail(400, numberingEpisodeMissing)
		}
		other, err := firstRow(w, "SELECT source_id FROM episode_aliases WHERE source_id=? AND episode_id=? AND (season<>? OR number<>?)", sourceID, episodeID, season, number)
		if err != nil {
			return nil, err
		}
		if other != nil {
			return nil, api.Fail(409, "Another source coordinate already maps to this native episode. Combined or split episodes need segment review.")
		}
		other, err = firstRow(w, "SELECT scheme,coordinate FROM episode_coordinate_aliases WHERE source_id=? AND episode_id=?", sourceID, episodeID)
		if err != nil {
			return nil, err
		}
		if other != nil {
			return nil, api.Fail(409, coordinateFrom(other).label()+" of this source already maps to this native episode. Combined or split episodes need segment review.")
		}
	}
	previous, err := firstRow(w, "SELECT * FROM episode_aliases WHERE source_id=? AND season=? AND number=?", sourceID, season, number)
	if err != nil {
		return nil, err
	}
	_, err = w.Exec("INSERT INTO episode_aliases VALUES (?,?,?,?,?) ON CONFLICT(source_id,season,number) DO UPDATE SET episode_id=excluded.episode_id,evidence=excluded.evidence",
		sourceID, season, number, episodeID, numberingValue(input, "evidence"))
	return numberingPrevious(previous, "source_id season number episode_id evidence"), err
}
