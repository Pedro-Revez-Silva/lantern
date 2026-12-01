package routes

import (
	"regexp"

	"lantern/internal/api"
	"lantern/internal/catalogue"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
)

var collectionTables = append([]store.Table{
	{Name: "collections", Columns: []string{"id", "profile_id", "name", "description", "archived_at", "created_at", "updated_at"}},
	{Name: "collection_titles", Columns: []string{"collection_id", "title_id", "position"}},
}, catalogueTables...)

const (
	messageCollectionMissing  = "Collection unavailable."
	messageCollectionText     = "Use a collection name up to 100 characters and description up to 1000 characters."
	messageCollectionLimit    = "This profile has reached its 100 collection limit."
	messageCollectionName     = "Choose a different collection name."
	messageCollectionArchived = "Restore this collection before changing its titles."
	messageCollectionFull     = "This collection has reached its 500 title limit."
)

var (
	collectionPath      = regexp.MustCompile(`^collections/[a-f0-9]{32}$`)
	collectionTitlePath = regexp.MustCompile(`^collections/[a-f0-9]{32}/titles/[^/]+$`)
	newCollectionFields = []api.Field{
		{Name: "name", Check: api.Text(api.Trim, api.Length(1, 100))},
		{Name: "description", Check: api.Text(api.Trim, api.Length(0, 1000)), Optional: true},
	}
	collectionEditFields = []api.Field{
		{Name: "name", Check: api.Text(api.Trim, api.Length(1, 100))},
		{Name: "description", Check: api.Text(api.Trim, api.Length(0, 1000))},
		{Name: "archived", Check: api.Boolean()},
	}
	collectedFields = []api.Field{{Name: "included", Check: api.Boolean()}}
)

type collectionSummary struct {
	ID          any                                 `json:"id"`
	Name        any                                 `json:"name"`
	Description any                                 `json:"description"`
	Archived    bool                                `json:"archived"`
	Count       any                                 `json:"count"`
	UpdatedAt   any                                 `json:"updatedAt"`
	Included    jsjson.Optional[bool]               `json:"included"`
	Titles      jsjson.Optional[[]*catalogue.Title] `json:"titles"`
}

type collectionRoutes struct {
	media media.Options
}

func (c collectionRoutes) routes(env nodeenv.Options) []api.Route {
	withheld := catalogueWithheld(env)
	route := func(method, path string, where func(string) bool, handle func(*api.Request) (api.Response, error)) api.Route {
		return api.Route{Group: "collections", Method: method, Path: path, Where: where, Tables: collectionTables, Withheld: withheld, Handle: handle, FallbackOnError: catalogue.ErrUnprovenDate}
	}
	return []api.Route{
		route("GET", "collections", nil, c.list),
		route("POST", "collections", nil, c.create),
		route("GET", "collections/:collection", collectionPath.MatchString, c.details),
		route("POST", "collections/:collection", collectionPath.MatchString, c.edit),
		route("POST", "collections/:collection/titles/:title", collectionTitlePath.MatchString, c.collect),
	}
}

func collectionText(name, description string) (string, string, error) {
	name, description = jsstring.Trim(name), jsstring.Trim(description)
	if name == "" || len(jsstring.Units(name)) > 100 || len(jsstring.Units(description)) > 1000 {
		return "", "", api.Fail(400, messageCollectionText)
	}
	return name, description, nil
}

func ownedCollection(m *catalogue.Model, profileID, collectionID string) (media.Row, error) {
	rows, err := m.Rows("SELECT * FROM collections WHERE id=? AND profile_id=?", collectionID, profileID)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, api.Fail(404, messageCollectionMissing)
	}
	return rows[0], nil
}

func scopedTitles(s *api.Scope) (string, []any, error) {
	clause, params, err := s.TitleScopeSQL("t")
	if err != nil {
		return "", nil, err
	}
	return "(? IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=?)) AND " + clause, append([]any{s.Profile.AgeLimit, s.Profile.AgeLimit}, params...), nil
}

func collectionCounts(s *api.Scope, m *catalogue.Model, rows []media.Row) (map[string]any, error) {
	ids := make([]string, 0, len(rows))
	for _, row := range rows {
		if id, ok := row["id"].Text(); ok {
			ids = append(ids, id)
		}
	}
	encoded, err := jsjson.Marshal(ids)
	if err != nil {
		return nil, err
	}
	clause, params, err := scopedTitles(s)
	if err != nil {
		return nil, err
	}
	counted, err := m.Rows("SELECT c.collection_id,COUNT(*) n FROM collection_titles c JOIN titles t ON t.id=c.title_id WHERE c.collection_id IN (SELECT value FROM json_each(?)) AND "+clause+" GROUP BY c.collection_id", append([]any{string(encoded)}, params...)...)
	if err != nil {
		return nil, err
	}
	counts := map[string]any{}
	for _, row := range counted {
		if id, ok := row["collection_id"].Text(); ok {
			counts[id] = row["n"].JS()
		}
	}
	return counts, nil
}

func summaryOf(row media.Row, counts map[string]any) collectionSummary {
	id, _ := row["id"].Text()
	count, known := counts[id]
	if !known {
		count = float64(0)
	}
	return collectionSummary{ID: row["id"].JS(), Name: row["name"].JS(), Description: row["description"].JS(), Archived: !row["archived_at"].IsNull(), Count: count, UpdatedAt: row["updated_at"].JS()}
}

func collectionTitleRows(s *api.Scope, m *catalogue.Model, id string) ([]media.Row, error) {
	clause, params, err := scopedTitles(s)
	if err != nil {
		return nil, err
	}
	return m.Rows("SELECT t.* FROM collection_titles c JOIN titles t ON t.id=c.title_id WHERE c.collection_id=? AND "+clause+" ORDER BY c.position,t.id LIMIT 500", append([]any{id}, params...)...)
}

func collectionDetails(s *api.Scope, m *catalogue.Model, profileID, collectionID string) (*collectionSummary, error) {
	row, err := ownedCollection(m, profileID, collectionID)
	if err != nil {
		return nil, err
	}
	rows, err := collectionTitleRows(s, m, collectionID)
	if err != nil {
		return nil, err
	}
	titles, err := m.TitlesOf(rows)
	if err != nil {
		return nil, err
	}
	counts, err := collectionCounts(s, m, []media.Row{row})
	if err != nil {
		return nil, err
	}
	summary := summaryOf(row, counts)
	summary.Titles = jsjson.Some(titles)
	return &summary, nil
}

func (c collectionRoutes) list(r *api.Request) (api.Response, error) {
	archived := 0
	if value, ok := r.SearchParam("archived"); ok && value == "true" {
		archived = 1
	}
	title, _ := r.SearchParam("title")
	var out []collectionSummary
	err := r.Read(func(s *api.Scope) error {
		if title != "" {
			if _, err := s.TitleRow(title); err != nil {
				return err
			}
		}
		m, err := catalogue.NewModel(s, c.media)
		if err != nil {
			return err
		}
		rows, err := m.Rows("SELECT * FROM collections WHERE profile_id=? AND (archived_at IS NOT NULL)=? ORDER BY updated_at DESC,id DESC LIMIT 100", s.Profile.ID, archived)
		if err != nil {
			return err
		}
		counts, err := collectionCounts(s, m, rows)
		if err != nil {
			return err
		}
		included := map[string]bool{}
		if title != "" {
			ids := make([]string, 0, len(rows))
			for _, row := range rows {
				if id, ok := row["id"].Text(); ok {
					ids = append(ids, id)
				}
			}
			encoded, err := jsjson.Marshal(ids)
			if err != nil {
				return err
			}
			found, err := m.Rows("SELECT collection_id FROM collection_titles WHERE collection_id IN (SELECT value FROM json_each(?)) AND title_id=?", string(encoded), title)
			if err != nil {
				return err
			}
			for _, row := range found {
				if id, ok := row["collection_id"].Text(); ok {
					included[id] = true
				}
			}
		}
		out = []collectionSummary{}
		for _, row := range rows {
			summary := summaryOf(row, counts)
			if title != "" {
				id, _ := row["id"].Text()
				summary.Included = jsjson.Some(included[id])
			}
			out = append(out, summary)
		}
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(out), nil
}

func (c collectionRoutes) details(r *api.Request) (api.Response, error) {
	var out *collectionSummary
	err := r.Read(func(s *api.Scope) error {
		m, err := catalogue.NewModel(s, c.media)
		if err != nil {
			return err
		}
		out, err = collectionDetails(s, m, s.Profile.ID, r.Param("collection"))
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(out), nil
}

func (c collectionRoutes) write(r *api.Request, work func(*api.Writing, *catalogue.Model) (string, error)) (api.Response, error) {
	var collectionID string
	err := r.Write(func(w *api.Writing) error {
		m, err := catalogue.NewModel(&w.Scope, c.media)
		if err != nil {
			return err
		}
		collectionID, err = work(w, m)
		if err != nil {
			return err
		}
		titles, err := collectionTitleRows(&w.Scope, m, collectionID)
		if err != nil {
			return err
		}
		return m.CheckMetadataDates(titles)
	})
	if err != nil {
		return api.Response{}, err
	}
	var out *collectionSummary
	err = r.Read(func(s *api.Scope) error {
		m, err := catalogue.NewModel(s, c.media)
		if err != nil {
			return err
		}
		out, err = collectionDetails(s, m, s.Profile.ID, collectionID)
		return committedMetadataError(err)
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(out), nil
}

func (c collectionRoutes) create(r *api.Request) (api.Response, error) {
	input, err := shaped(r, true, newCollectionFields)
	if err != nil {
		return api.Response{}, err
	}
	description := ""
	if input.present("description") {
		description = input.text("description")
	}
	return c.write(r, func(w *api.Writing, m *catalogue.Model) (string, error) {
		name, description, err := collectionText(input.text("name"), description)
		if err != nil {
			return "", err
		}
		var count float64
		if err := w.QueryRow("SELECT COUNT(*) n FROM collections WHERE profile_id=?", w.Profile.ID).Scan(&count); err != nil {
			return "", err
		}
		if count >= 100 {
			return "", api.Fail(409, messageCollectionLimit)
		}
		taken, err := exists(w, "SELECT id FROM collections WHERE profile_id=? AND name=? COLLATE NOCASE AND archived_at IS NULL", w.Profile.ID, name)
		if err != nil {
			return "", err
		}
		if taken {
			return "", api.Fail(409, messageCollectionName)
		}
		id, now := newID(), w.Now()
		if _, err := w.Exec("INSERT INTO collections (id,profile_id,name,description,created_at,updated_at) VALUES (?,?,?,?,?,?)", id, w.Profile.ID, name, description, now, now); err != nil {
			return "", err
		}
		return id, nil
	})
}

func (c collectionRoutes) edit(r *api.Request) (api.Response, error) {
	input, err := shaped(r, true, collectionEditFields)
	if err != nil {
		return api.Response{}, err
	}
	collectionID := r.Param("collection")
	archived := input.flag("archived")
	return c.write(r, func(w *api.Writing, m *catalogue.Model) (string, error) {
		name, description, err := collectionText(input.text("name"), input.text("description"))
		if err != nil {
			return "", err
		}
		row, err := ownedCollection(m, w.Profile.ID, collectionID)
		if err != nil {
			return "", err
		}
		if !archived {
			taken, err := exists(w, "SELECT id FROM collections WHERE profile_id=? AND name=? COLLATE NOCASE AND archived_at IS NULL AND id<>?", w.Profile.ID, name, collectionID)
			if err != nil {
				return "", err
			}
			if taken {
				return "", api.Fail(409, messageCollectionName)
			}
		}
		now := w.Now()
		var archivedAt any
		if archived {
			archivedAt = row["archived_at"].JS()
			if archivedAt == nil {
				archivedAt = now
			}
		}
		if _, err := w.Exec("UPDATE collections SET name=?,description=?,archived_at=?,updated_at=? WHERE id=?", name, description, archivedAt, now, collectionID); err != nil {
			return "", err
		}
		return collectionID, nil
	})
}

func (c collectionRoutes) collect(r *api.Request) (api.Response, error) {
	input, err := shaped(r, true, collectedFields)
	if err != nil {
		return api.Response{}, err
	}
	collectionID, titleID := r.Param("collection"), r.Param("title")
	included := input.flag("included")
	return c.write(r, func(w *api.Writing, m *catalogue.Model) (string, error) {
		row, err := ownedCollection(m, w.Profile.ID, collectionID)
		if err != nil {
			return "", err
		}
		if !row["archived_at"].IsNull() {
			return "", api.Fail(409, messageCollectionArchived)
		}
		if included {
			if _, err := w.TitleRow(titleID); err != nil {
				return "", err
			}
			present, err := exists(w, "SELECT title_id FROM collection_titles WHERE collection_id=? AND title_id=?", collectionID, titleID)
			if err != nil {
				return "", err
			}
			if !present {
				var count float64
				if err := w.QueryRow("SELECT COUNT(*) n FROM collection_titles WHERE collection_id=?", collectionID).Scan(&count); err != nil {
					return "", err
				}
				if count >= 500 {
					return "", api.Fail(409, messageCollectionFull)
				}
				if _, err := w.Exec("INSERT INTO collection_titles VALUES (?,?,(SELECT COALESCE(MAX(position),0)+1 FROM collection_titles WHERE collection_id=?))", collectionID, titleID, collectionID); err != nil {
					return "", err
				}
			}
		} else if _, err := w.Exec("DELETE FROM collection_titles WHERE collection_id=? AND title_id=?", collectionID, titleID); err != nil {
			return "", err
		}
		if _, err := w.Exec("UPDATE collections SET updated_at=? WHERE id=?", w.Now(), collectionID); err != nil {
			return "", err
		}
		return collectionID, nil
	})
}
