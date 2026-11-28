package routes

import (
	"slices"

	"lantern/internal/api"
	"lantern/internal/catalogue"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
)

var watchedTables = append([]store.Table{
	{Name: "progress", Columns: []string{"profile_id", "item_id", "title_id", "position", "duration", "completed", "activity_order", "updated_at"}},
	{Name: "viewing_sessions", Columns: []string{"id", "profile_id", "title_id", "item_id", "session_key", "source", "position", "duration", "completed", "updated_at"}},
}, catalogueTables...)

const (
	messageReviewedOnce   = "Choose the reviewed episodes of the whole series once each."
	messageReviewedSeries = "Reviewed episodes apply only to a whole series."
	messageSeasonsLoading = "Load all season episode details before marking the entire series watched. Individual episodes can still be updated."
	messageReviewedStale  = "The episodes of this series changed. Review the latest list and try again."
	messageEpisodeGone    = "This episode is unavailable."
)

func reviewedEpisodes(value any) (any, bool) {
	list, ok := value.([]any)
	if !ok || len(list) < 1 || len(list) > 1000 {
		return nil, false
	}
	for _, item := range list {
		text, ok := item.(string)
		if !ok || jsstring.CodePoints(text) < 1 || jsstring.CodePoints(text) > 200 {
			return nil, false
		}
	}
	return list, true
}

var watchedFields = []api.Field{
	{Name: "watched", Check: api.Boolean()},
	{Name: "episodeId", Check: api.Text(), Optional: true},
	{Name: "reviewedEpisodeIds", Check: reviewedEpisodes, Optional: true},
}

type watchedRoutes struct {
	media media.Options
}

func (wr watchedRoutes) routes(env nodeenv.Options) []api.Route {
	return []api.Route{{Group: "watched", Method: "POST", Path: "watched/:title/*", Tables: watchedTables, Withheld: catalogueWithheld(env), Handle: wr.mark}}
}

type watchItem struct {
	id, duration any
}

func (wr watchedRoutes) mark(r *api.Request) (api.Response, error) {
	input, err := shaped(r, false, watchedFields)
	if err != nil {
		return api.Response{}, err
	}
	titleID := r.Param("title")
	watched := input.flag("watched")
	episodeID := input.text("episodeId")
	var reviewed []string
	if list, ok := input.value("reviewedEpisodeIds").([]any); ok {
		for _, item := range list {
			reviewed = append(reviewed, item.(string))
		}
	}
	if input.present("reviewedEpisodeIds") {
		seen := map[string]bool{}
		for _, id := range reviewed {
			seen[id] = true
		}
		if episodeID != "" || len(seen) != len(reviewed) {
			return api.Response{}, api.Fail(400, messageReviewedOnce)
		}
	}
	if err := r.Read(func(s *api.Scope) error {
		m, err := catalogue.NewModel(s, wr.media)
		if err != nil {
			return err
		}
		_, err = m.TitleByID(titleID)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	err = r.Write(func(w *api.Writing) error {
		m, err := catalogue.NewModel(&w.Scope, wr.media)
		if err != nil {
			return err
		}
		title, err := m.WatchedTitle(titleID)
		if err != nil {
			return err
		}
		series := title.Kind == any("series")
		if input.present("reviewedEpisodeIds") && !series {
			return api.Fail(400, messageReviewedSeries)
		}
		if series && watched && episodeID == "" {
			for _, season := range title.Seasons {
				count := 0.0
				for _, e := range title.Episodes {
					if same(e.Season, season.Number) {
						count++
					}
				}
				if !season.Loaded || count < season.EpisodeCount {
					return api.Fail(409, messageSeasonsLoading)
				}
			}
		}
		if input.present("reviewedEpisodeIds") {
			stale := len(reviewed) != len(title.Episodes)
			for _, e := range title.Episodes {
				id, isText := e.ID.(string)
				stale = stale || !isText || !slices.Contains(reviewed, id)
			}
			if stale {
				return api.Fail(409, messageReviewedStale)
			}
		}
		episodes := title.Episodes
		if episodeID != "" {
			episodes = nil
			for _, e := range title.Episodes {
				if same(e.ID, episodeID) {
					episodes = append(episodes, e)
				}
			}
			if len(episodes) == 0 {
				return api.Fail(404, messageEpisodeGone)
			}
		}
		var items []watchItem
		if series {
			for _, e := range episodes {
				items = append(items, watchItem{id: e.ID, duration: e.Duration})
			}
		} else {
			items = []watchItem{{id: title.ID, duration: title.Duration}}
		}
		return markItems(w, title.ID, items, watched)
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(ok{OK: true}), nil
}

type prior struct {
	completed bool
	position  float64
}

func markItems(w *api.Writing, titleID any, items []watchItem, watched bool) error {
	ids := make([]any, len(items))
	for i, item := range items {
		ids[i] = item.id
	}
	encoded, err := jsjson.Marshal(ids)
	if err != nil {
		return err
	}
	rows, err := w.Query("SELECT item_id,completed,position FROM progress WHERE profile_id=? AND item_id IN (SELECT value FROM json_each(?))", w.Profile.ID, string(encoded))
	if err != nil {
		return err
	}
	priors := map[any]prior{}
	for rows.Next() {
		var item, completed, position store.Value
		if err := rows.Scan(&item, &completed, &position); err != nil {
			rows.Close()
			return err
		}
		if _, seen := priors[item.JS()]; !seen {
			priors[item.JS()] = prior{completed: completed.Truthy(), position: api.Number(position.JS())}
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	changes := func(item watchItem) (bool, bool) {
		before, known := priors[item.id]
		return known, before.completed != watched || (!watched && before.position > 0)
	}
	pending := false
	for _, item := range items {
		known, changed := changes(item)
		pending = pending || !known || changed
	}
	if !pending {
		return nil
	}
	order := items
	if !watched {
		order = make([]watchItem, len(items))
		for i, item := range items {
			order[len(items)-1-i] = item
		}
	}
	for _, item := range order {
		var position any = float64(0)
		if watched {
			position = item.duration
		}
		if _, changed := changes(item); changed {
			if _, err := w.Exec(`INSERT INTO viewing_sessions (id,profile_id,title_id,item_id,session_key,source,position,duration,completed) VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(profile_id,session_key) DO UPDATE SET position=excluded.position,duration=excluded.duration,completed=MAX(viewing_sessions.completed,excluded.completed),updated_at=CURRENT_TIMESTAMP`,
				newID(), w.Profile.ID, titleID, item.id, "manual-"+newID(), "manual", position, item.duration, flag(watched)); err != nil {
				return err
			}
		}
		if _, err := w.Exec(`INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed,activity_order) VALUES (?,?,?,?,?,?,(SELECT COALESCE(MAX(activity_order),0)+1 FROM progress))
       ON CONFLICT(profile_id,item_id) DO UPDATE SET position=excluded.position,duration=excluded.duration,completed=excluded.completed,activity_order=excluded.activity_order,updated_at=CURRENT_TIMESTAMP`,
			w.Profile.ID, item.id, titleID, position, item.duration, flag(watched)); err != nil {
			return err
		}
	}
	return nil
}
