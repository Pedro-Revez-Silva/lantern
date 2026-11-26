package routes

import (
	"regexp"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/store"
)

var preferenceTables = []store.Table{{Name: "profiles", Columns: []string{"id", "preferences"}}}

var locale = api.Text(api.Trim, api.Length(2, 35), api.Matches(regexp.MustCompile(`^(?:off|original|[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)$`)))

var qualityCap = api.Nullable(api.Integer(1, 2160))

var preferenceFields = []api.Field{
	{Name: "subtitleLanguage", Check: locale, Optional: true},
	{Name: "audioLanguage", Check: locale, Optional: true},
	{Name: "audioRole", Check: api.OneOf("main", "commentary", "description"), Optional: true},
	{Name: "qualityCap", Check: qualityCap, Optional: true},
	{Name: "liveQualityCap", Check: qualityCap, Optional: true},
	{Name: "recordingQualityCap", Check: qualityCap, Optional: true},
}

const preferencesOf = "SELECT preferences FROM profiles WHERE id=?"

func readPreferences(r *api.Request) (api.Response, error) {
	var stored store.Value
	if err := r.Store().QueryRow(r.Context(), preferencesOf, r.Profile.ID).Scan(&stored); err != nil {
		return api.Response{}, err
	}
	preferences, err := api.ParseColumn(stored.JS())
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(preferences), nil
}

func savePreferences(r *api.Request) (api.Response, error) {
	body, err := r.ReadJSON()
	if err != nil {
		return api.Response{}, err
	}
	input, err := api.Shape(body, preferenceFields...)
	if err != nil {
		return api.Response{}, err
	}
	fresh, err := r.CheckedProfile()
	if err != nil {
		return api.Response{}, err
	}
	err = r.Store().Write(r.Context(), func(tx *store.Tx) error {
		var stored store.Value
		if err := tx.QueryRow(r.Context(), preferencesOf, fresh.ID).Scan(&stored); err != nil {
			return err
		}
		previous, err := api.ParseColumn(stored.JS())
		if err != nil {
			return err
		}
		merged := jsjson.NewObject()
		jsjson.Spread(merged, previous)
		jsjson.Spread(merged, input)
		encoded, err := jsjson.Marshal(merged)
		if err != nil {
			return err
		}
		_, err = tx.Exec(r.Context(), "UPDATE profiles SET preferences=? WHERE id=?", string(encoded), r.Profile.ID)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(input), nil
}
