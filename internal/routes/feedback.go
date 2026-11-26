package routes

import (
	"database/sql"
	"errors"

	"lantern/internal/api"
	"lantern/internal/store"
)

var feedbackTables = []store.Table{{Name: "recommendation_feedback", Columns: []string{"profile_id", "title_id", "signal"}}}

type recommendationSignal struct {
	Signal any `json:"signal"`
}

func recommendationFeedback(r *api.Request) (api.Response, error) {
	var feedback recommendationSignal
	err := r.Read(func(s *api.Scope) error {
		if _, err := s.TitleRow(r.Param("title")); err != nil {
			return err
		}
		var signal store.Value
		err := s.QueryRow("SELECT signal FROM recommendation_feedback WHERE profile_id=? AND title_id=?", s.Profile.ID, r.Param("title")).Scan(&signal)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		feedback.Signal = signal.JS()
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(feedback), nil
}
