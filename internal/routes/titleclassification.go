package routes

import (
	"net/http"

	"lantern/internal/api"
	"lantern/internal/store"
)

const titleClassificationGroup = "title-classification"

var titleClassificationTables = []store.Table{
	{Name: "titles", Columns: []string{"id", "age_rating"}},
	{Name: "title_overrides", Columns: []string{"title_id"}},
}

var titleClassificationFields = []api.Field{
	{Name: "ageRating", Check: api.Nullable(api.Integer(0, 21))},
}

func titleClassificationRoute() api.Route {
	return api.Route{Group: titleClassificationGroup, Method: http.MethodPatch, Path: "titles/:title/*",
		Tables: titleClassificationTables, NotReady: "manual title classification awaits review", Handle: classifyTitle}
}

func canClassifyTitle(s *api.Scope, id string) error {
	if _, err := s.RequireAdministrator(); err != nil {
		return err
	}
	_, err := s.TitleRow(id)
	return err
}

func classifyTitle(r *api.Request) (api.Response, error) {
	id := r.Param("title")
	if err := r.Read(func(s *api.Scope) error { return canClassifyTitle(s, id) }); err != nil {
		return api.Response{}, err
	}
	data, err := shaped(r, false, titleClassificationFields)
	if err != nil {
		return api.Response{}, err
	}
	err = r.Write(func(w *api.Writing) error {
		if err := canClassifyTitle(&w.Scope, id); err != nil {
			return err
		}
		if _, err := w.Exec("UPDATE titles SET age_rating=? WHERE id=?", data.value("ageRating"), id); err != nil {
			return err
		}
		_, err := w.Exec("INSERT OR IGNORE INTO title_overrides (title_id) VALUES (?)", id)
		return err
	})
	return api.JSON(ok{OK: true}), err
}
