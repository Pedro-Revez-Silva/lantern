package routes

import (
	"errors"
	"net/http"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
)

const (
	tvSourceChanged = "The channel source changed. Reload the channel and review its classification again."
	tvGuideChanged  = "The TV source changed. Reload guide settings before saving."
)

var tvAgeField = api.Nullable(api.Integer(0, 21))

func (g *tvRefresh) refreshForManager(r *api.Request) error {
	if err := r.Read(requireTVAdministrator); err != nil {
		return refreshProfileError(err, true)
	}
	err := g.refresh(r.Context(), false, func(work func(*api.Writing) error) error {
		return r.Write(func(w *api.Writing) error {
			if err := requireTVAdministrator(&w.Scope); err != nil {
				return err
			}
			return work(w)
		})
	})
	return refreshProfileError(err, true)
}

func requireTVAdministrator(s *api.Scope) error {
	_, err := s.RequireAdministrator()
	return err
}

func (g *tvRefresh) favorite(r *api.Request) (api.Response, error) {
	raw, err := r.ReadJSON()
	if err != nil {
		return api.Response{}, err
	}
	input, err := api.Shape(raw, api.Field{Name: "favorite", Check: api.Boolean()})
	if err != nil {
		return api.Response{}, err
	}
	id := r.Param("channel")
	favorite, _ := input.Get("favorite")
	err = r.Write(func(w *api.Writing) error {
		if err := g.visibleChannel(&w.Scope, id); err != nil {
			return err
		}
		statement := "DELETE FROM tv_favorites WHERE profile_id=? AND channel_id=?"
		if favorite == true {
			statement = "INSERT OR IGNORE INTO tv_favorites VALUES (?,?)"
		}
		_, err := w.Exec(statement, w.Profile.ID, id)
		return err
	})
	return api.JSON(struct {
		OK bool `json:"ok"`
	}{true}), refreshProfileError(err, true)
}

func (g *tvRefresh) visibleChannel(s *api.Scope, id string) error {
	channel, err := firstRow(s, "SELECT * FROM tv_channels WHERE id=? AND present=1", id)
	if err != nil {
		return err
	}
	catalog := tvGuideSnapshot{
		Configured: g.keys.tv.Playlist != "", Demo: g.demo,
		InvalidSelection: g.selection.problem != "", Bindings: map[string]string{id: g.selection.binding(id)},
	}
	_, visible, err := (tvGuideModel{tvGuideSnapshot: catalog, queries: g.keys, scope: s}).visible(channel)
	if err != nil {
		return err
	}
	if !visible {
		return api.Fail(http.StatusNotFound, "This channel is unavailable for this profile.")
	}
	return nil
}

func (g *tvRefresh) classifyChannel(r *api.Request) (api.Response, error) {
	id := r.Param("channel")
	before, err := g.readClassificationRevision(r, id)
	if err != nil {
		return api.Response{}, refreshProfileError(err, true)
	}
	raw, err := r.ReadJSON()
	if err != nil {
		return api.Response{}, err
	}
	input, err := api.Shape(raw,
		api.Field{Name: "ageRating", Check: tvAgeField},
		api.Field{Name: "classificationRevision", Check: api.Text(api.Matches(tvRevisionID)), Optional: true})
	if err != nil {
		return api.Response{}, err
	}
	age, _ := input.Get("ageRating")
	revision, hasRevision := input.Get("classificationRevision")
	err = r.Write(func(w *api.Writing) error {
		if err := requireTVAdministrator(&w.Scope); err != nil {
			return err
		}
		current, loaded, err := g.checkedChannelRevision(w, id)
		if err != nil {
			return err
		}
		if current != before {
			return api.Fail(http.StatusConflict, tvSourceChanged)
		}
		if err := g.visibleChannel(&w.Scope, id); err != nil {
			return err
		}
		if g.keys.tv.Playlist != "" && !loaded {
			return api.Fail(http.StatusConflict, "Refresh the current IPTV source before classifying channels.")
		}
		_, selected := g.selection.entries[id]
		if selected && !hasRevision || hasRevision && revision != current {
			return api.Fail(http.StatusConflict, tvSourceChanged)
		}
		key := g.keys.playlistKey
		if binding := g.selection.binding(id); binding != "" {
			key = digestText(key + binding)
		}
		if _, err := w.Exec("UPDATE tv_channels SET age_rating=?,source_key=? WHERE id=?", age, key, id); err != nil {
			return err
		}
		return g.refreshClassificationsFor(w, &id)
	})
	return api.JSON(struct {
		OK bool `json:"ok"`
	}{true}), refreshProfileError(err, true)
}

func (g *tvRefresh) readClassificationRevision(r *api.Request, id string) (string, error) {
	var before string
	read := func() error {
		return r.Read(func(s *api.Scope) error {
			if err := requireTVAdministrator(s); err != nil {
				return err
			}
			var err error
			before, _, err = g.checkedChannelRevision(s, id)
			return err
		})
	}
	if err := read(); !errors.Is(err, errTVSourceSalt) {
		return before, err
	}
	if err := r.Write(ensureTVSourceSalt); err != nil {
		return "", err
	}
	err := read()
	return before, err
}

func (g *tvRefresh) checkedChannelRevision(q recordingQueries, id string) (string, bool, error) {
	catalog := g.currentCatalog()
	if catalog.generation != nil {
		generation, err := firstRow(q, "SELECT value FROM settings WHERE key='tv_native_refresh_generation'")
		if err != nil {
			return "", false, err
		}
		if !jsEqual(generation["value"], *catalog.generation) {
			return "", false, api.Fail(http.StatusConflict, tvSourceChanged)
		}
	}
	address := ""
	if entry, loaded := catalog.channels[id]; loaded {
		address = entry.URL.String()
	}
	var salt []byte
	if address != "" {
		var err error
		salt, err = currentTVSourceSalt(q)
		if err != nil {
			return "", false, err
		}
		if salt == nil {
			return "", false, errTVSourceSalt
		}
	}
	return g.classificationRevision(id, address, salt), catalog.generation != nil, nil
}

type tvGuideRevision struct {
	Signature string `json:"signature"`
	Revision  string `json:"revision"`
}

func (g *tvRefresh) currentGuideRevision(q recordingQueries) (tvGuideRevision, error) {
	signature := g.keys.playlistKey + ":" + g.keys.guideKey
	if selections := jsstring.Trim(g.keys.tv.ProgramSelections); selections != "" {
		signature += ":" + digestText(selections)
	}
	record := tvGuideRevision{Signature: digestText(signature)}
	row, err := firstRow(q, "SELECT value FROM settings WHERE key='tv_config_revision'")
	if err != nil || row == nil {
		return record, err
	}
	raw, ok := row["value"].Text()
	if !ok {
		return record, api.ErrUnproven
	}
	decoded, err := jsjson.Parse(raw)
	if err != nil {
		return record, api.ErrUnproven
	}
	if object, ok := decoded.(*jsjson.Object); ok {
		sig, _ := object.Get("signature")
		if sig == record.Signature {
			revision, _ := object.Get("revision")
			record.Revision, ok = revision.(string)
			if !ok {
				return record, api.ErrUnproven
			}
		}
	}
	return record, nil
}

func (g *tvRefresh) ensureGuideRevision(r *api.Request) error {
	var record tvGuideRevision
	err := r.Read(func(s *api.Scope) error {
		if err := requireTVAdministrator(s); err != nil {
			return err
		}
		var err error
		record, err = g.currentGuideRevision(s)
		return err
	})
	if err != nil || record.Revision != "" {
		return err
	}
	return r.Write(func(w *api.Writing) error {
		if err := requireTVAdministrator(&w.Scope); err != nil {
			return err
		}
		record, err := g.currentGuideRevision(w)
		if err != nil || record.Revision != "" {
			return err
		}
		record.Revision = newID()
		encoded, err := jsjson.Marshal(record)
		if err != nil {
			return err
		}
		return tvSetting(w, "tv_config_revision", string(encoded))
	})
}

func (g *tvRefresh) guideIsCurrent(q recordingQueries) (bool, error) {
	setting, err := firstRow(q, "SELECT value FROM settings WHERE key='tv_guide_source'")
	return jsEqual(setting["value"], g.keys.guideKey), err
}

func (g *tvRefresh) saveGuideSetting(r *api.Request, fields []api.Field, mutate func(*api.Writing, *jsjson.Object) error) (api.Response, error) {
	if err := g.refreshForManager(r); err != nil {
		return api.Response{}, err
	}
	raw, err := r.ReadJSON()
	if err != nil {
		return api.Response{}, err
	}
	fields = append(fields,
		api.Field{Name: "sourceRevision", Check: api.Text(api.Matches(tvRevisionID))},
		api.Field{Name: "reason", Check: api.Text(api.Trim, api.Length(4, 500))},
	)
	input, err := api.StrictShape(raw, fields...)
	if err != nil {
		return api.Response{}, err
	}
	if err := g.ensureGuideRevision(r); err != nil {
		return api.Response{}, refreshProfileError(err, true)
	}
	revision, _ := input.Get("sourceRevision")
	err = r.Write(func(w *api.Writing) error {
		if err := requireTVAdministrator(&w.Scope); err != nil {
			return err
		}
		current, err := g.currentGuideRevision(w)
		if err != nil {
			return err
		}
		if current.Revision != revision {
			return api.Fail(http.StatusConflict, tvGuideChanged)
		}
		return mutate(w, input)
	})
	return api.JSON(struct {
		OK bool `json:"ok"`
	}{true}), refreshProfileError(err, true)
}

func (g *tvRefresh) mapping(r *api.Request) (api.Response, error) {
	fields := []api.Field{
		{Name: "channelId", Check: api.Text(api.Length(0, 100))},
		{Name: "mode", Check: api.OneOf("auto", "manual", "none")},
		{Name: "guideId", Check: api.Text(api.Length(0, 512)), Optional: true},
	}
	return g.saveGuideSetting(r, fields, func(w *api.Writing, input *jsjson.Object) error {
		id, _ := input.Get("channelId")
		mode, _ := input.Get("mode")
		guide, _ := input.Get("guideId")
		reason, _ := input.Get("reason")
		channel, err := firstRow(w, "SELECT id FROM tv_channels WHERE id=? AND present=1 AND sample=0", id)
		if err != nil {
			return err
		}
		if channel == nil {
			return api.Fail(http.StatusNotFound, "This channel is unavailable.")
		}
		if mode == "manual" {
			current, err := g.guideIsCurrent(w)
			if err != nil {
				return err
			}
			available, err := firstRow(w, "SELECT id FROM tv_guide_channels WHERE id=?", guide)
			if err != nil {
				return err
			}
			if !current || available == nil {
				return api.Fail(http.StatusConflict, "Choose a channel from the current programme guide.")
			}
		} else {
			guide = nil
		}
		key := g.keys.guideKey
		if binding := g.selection.binding(api.JSString(id)); binding != "" {
			key = digestText(key + binding)
		}
		if _, err := w.Exec(`INSERT INTO tv_channel_mapping VALUES (?,?,?,?) ON CONFLICT(channel_id) DO UPDATE
			SET source_key=excluded.source_key,mode=excluded.mode,guide_id=excluded.guide_id`, id, key, mode, guide); err != nil {
			return err
		}
		if err := g.rebuildGuide(w); err != nil {
			return err
		}
		detail := jsjson.NewObject()
		detail.Set("mode", mode)
		detail.Set("guideId", guide)
		detail.Set("reason", reason)
		return auditTVGuide(w, "guide-mapping", id, detail)
	})
}

func (g *tvRefresh) rating(r *api.Request) (api.Response, error) {
	fields := []api.Field{
		{Name: "system", Check: api.Text(api.Trim, api.Length(0, 100))},
		{Name: "value", Check: api.Text(api.Trim, api.Length(1, 100))},
		{Name: "age", Check: tvAgeField},
	}
	return g.saveGuideSetting(r, fields, func(w *api.Writing, input *jsjson.Object) error {
		system, _ := input.Get("system")
		value, _ := input.Get("value")
		age, _ := input.Get("age")
		reason, _ := input.Get("reason")
		current, err := g.guideIsCurrent(w)
		if err != nil {
			return err
		}
		if !current {
			return api.Fail(http.StatusConflict, "Refresh the current programme guide first.")
		}
		if age == nil {
			_, err = w.Exec("DELETE FROM tv_rating_rules WHERE source_key=? AND system=? AND value=?", g.keys.guideKey, system, value)
		} else {
			label, err := firstRow(w, "SELECT system FROM tv_guide_ratings WHERE system=? AND value=?", system, value)
			if err != nil {
				return err
			}
			if label == nil {
				return api.Fail(http.StatusConflict, "Choose a rating present in the current programme guide.")
			}
			_, err = w.Exec(`INSERT INTO tv_rating_rules VALUES (?,?,?,?) ON CONFLICT(source_key,system,value)
				DO UPDATE SET age=excluded.age`, g.keys.guideKey, system, value, age)
			if err != nil {
				return err
			}
		}
		if err != nil {
			return err
		}
		detail := jsjson.NewObject()
		detail.Set("system", system)
		detail.Set("value", value)
		detail.Set("age", age)
		detail.Set("reason", reason)
		if err := auditTVGuide(w, "rating-rule", nil, detail); err != nil {
			return err
		}
		return g.refreshClassifications(w)
	})
}

func auditTVGuide(w *api.Writing, kind string, channel any, detail *jsjson.Object) error {
	data, err := jsjson.Marshal(detail)
	if err != nil {
		return err
	}
	_, err = w.Exec("INSERT INTO tv_guide_events VALUES (?,?,?,?,?,?)", newID(), w.Profile.ID, channel, kind, string(data), w.Now())
	return err
}
