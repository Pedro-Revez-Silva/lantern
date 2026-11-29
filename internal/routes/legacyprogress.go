package routes

import (
	"math"
	"net/http"

	"lantern/internal/api"
	"lantern/internal/store"
)

const legacyProgressGroup = "legacy-progress"

var legacyProgressFields = []api.Field{
	{Name: "itemId", Check: api.Text()},
	{Name: "position", Check: finiteBetween(0, 1000000)},
	{Name: "duration", Check: finiteBetween(math.SmallestNonzeroFloat64, 1000000)},
	{Name: "completed", Check: api.Boolean()},
	{Name: "sessionKey", Check: api.Text(api.Matches(versionHistoryGrammar)), Optional: true},
}

var legacyProgressTables = []store.Table{
	{Name: "progress", Columns: []string{"profile_id", "item_id", "title_id", "position", "duration", "completed", "activity_order", "updated_at"}},
	{Name: "viewing_sessions", Columns: []string{"id", "profile_id", "session_key", "title_id", "item_id", "source", "position", "duration", "completed", "updated_at"}},
	{Name: "episode_file_segments", Columns: []string{"episode_id"}},
	{Name: "episodes", Columns: []string{"id", "title_id"}},
}

func legacyProgressRoute() api.Route {
	return api.Route{Group: legacyProgressGroup, Method: http.MethodPost, Path: "progress/:title/*", Tables: legacyProgressTables,
		NotReady: "legacy progress saves await review", Handle: saveLegacyProgress}
}

func saveLegacyProgress(r *api.Request) (api.Response, error) {
	data, err := shaped(r, false, legacyProgressFields)
	if err != nil {
		return api.Response{}, err
	}
	input := versionProgressInput{
		item: data.text("itemId"), session: optionalText(data, "sessionKey"),
		position: data.value("position").(float64), duration: data.value("duration").(float64), completed: data.flag("completed"),
	}
	title := r.Param("title")
	err = r.Write(func(w *api.Writing) error {
		if err := checkLegacyProgressSource(w, title, input.item); err != nil {
			return err
		}
		if _, err := w.TitleRow(title); err != nil {
			return err
		}
		var kind store.Value
		if err := w.QueryRow("SELECT kind FROM titles WHERE id=?", title).Scan(&kind); err != nil {
			return err
		}
		switch kind.JS() {
		case "series":
			episode, err := exists(w, "SELECT 1 FROM episodes WHERE id=? AND title_id=?", input.item, title)
			if err != nil {
				return err
			}
			if !episode {
				return api.Fail(400, "Unknown episode.")
			}
		case "movie":
			if input.item != title {
				return api.Fail(400, "Unknown media item.")
			}
		}
		return writeItemProgress(w, title, input, math.Min(input.position, input.duration))
	})
	return api.JSON(ok{OK: true}), err
}

func checkLegacyProgressSource(w *api.Writing, title, item string) error {
	guards := []struct {
		table, predicate, message string
		args                      []any
	}{
		{"episode_file_segments", "episode_id=?", "This episode plays from a reviewed range of a combined file. Update Lantern on this device to save its progress.", []any{item}},
		{"episode_part_sets", "episode_id=?", "This episode is joined from separate files. Update Lantern on this device to save its progress.", []any{item}},
		{"media_default_promotions", "title_id=? AND item_id=?", "This item’s default version changed after a reviewed upgrade, so this app cannot say which version it played. Update Lantern on this device to save progress; your saved places on each version are unchanged.", []any{title, item}},
	}
	for _, guard := range guards {
		hasTable, err := tableExists(&w.Scope, guard.table)
		if err != nil {
			return err
		}
		if !hasTable {
			continue
		}
		managed, err := exists(w, "SELECT 1 FROM "+guard.table+" WHERE "+guard.predicate+" LIMIT 1", guard.args...)
		if err != nil {
			return err
		}
		if managed {
			return api.Fail(409, guard.message)
		}
	}
	return nil
}
