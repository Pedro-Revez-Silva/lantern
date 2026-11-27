package routes

import (
	"database/sql"
	"errors"

	"lantern/internal/api"
	"lantern/internal/store"
)

var tasteTables = []store.Table{
	{Name: "recommendation_feedback", Columns: []string{"profile_id", "title_id", "signal", "updated_at"}},
	{Name: "favorites", Columns: []string{"profile_id", "title_id"}},
	{Name: "taste_choice_events", Columns: []string{"profile_id", "title_id", "first_at"}},
	{Name: "titles", Columns: []string{"id", "name", "age_rating"}},
	{Name: "files", Columns: []string{"title_id", "library_id"}},
}

var (
	feedbackFields  = []api.Field{{Name: "signal", Check: api.Nullable(api.OneOf("like", "dislike", "hide"))}}
	tasteFields     = []api.Field{{Name: "taste", Check: api.OneOf("like", "dislike", "hide", "none")}}
	favouriteFields = []api.Field{{Name: "favorite", Check: api.Boolean()}}
)

type personalTaste struct {
	Liked                bool `json:"liked"`
	RecommendationSignal any  `json:"recommendationSignal"`
}

func tasteOf(s *api.Scope, titleID string) (personalTaste, bool, error) {
	favourite, err := present(s.QueryRow("SELECT 1 FROM favorites WHERE profile_id=? AND title_id=?", s.Profile.ID, titleID))
	if err != nil {
		return personalTaste{}, false, err
	}
	var signal store.Value
	err = s.QueryRow("SELECT signal FROM recommendation_feedback WHERE profile_id=? AND title_id=?", s.Profile.ID, titleID).Scan(&signal)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return personalTaste{}, false, err
	}
	text, _ := signal.Text()
	return personalTaste{Liked: favourite || text == "like", RecommendationSignal: signal.JS()}, favourite, nil
}

func exists(w *api.Writing, query string, args ...any) (bool, error) {
	var found any
	err := w.QueryRow(query, args...).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

func recordTasteChoice(w *api.Writing, titleID string) error {
	_, err := w.Exec("INSERT OR IGNORE INTO taste_choice_events (profile_id,title_id,first_at) VALUES (?,?,?)", w.Profile.ID, titleID, w.Now())
	return err
}

func writeSignal(w *api.Writing, titleID string, signal any) error {
	if signal == nil {
		_, err := w.Exec("DELETE FROM recommendation_feedback WHERE profile_id=? AND title_id=?", w.Profile.ID, titleID)
		return err
	}
	_, err := w.Exec("INSERT INTO recommendation_feedback VALUES (?,?,?,?) ON CONFLICT(profile_id,title_id) DO UPDATE SET signal=excluded.signal,updated_at=excluded.updated_at", w.Profile.ID, titleID, signal, w.Now())
	return err
}

func saveFeedback(r *api.Request) (api.Response, error) {
	input, err := shaped(r, true, feedbackFields)
	if err != nil {
		return api.Response{}, err
	}
	signal := input.value("signal")
	titleID := r.Param("title")
	err = r.Write(func(w *api.Writing) error {
		if _, err := w.TitleRow(titleID); err != nil {
			return err
		}
		if err := recordTasteChoice(w, titleID); err != nil {
			return err
		}
		return writeSignal(w, titleID, signal)
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(recommendationSignal{Signal: signal}), nil
}

func saveTaste(r *api.Request) (api.Response, error) {
	input, err := shaped(r, true, tasteFields)
	if err != nil {
		return api.Response{}, err
	}
	taste := input.text("taste")
	titleID := r.Param("title")
	err = r.Write(func(w *api.Writing) error {
		if _, err := w.TitleRow(titleID); err != nil {
			return err
		}
		return applyTaste(w, titleID, func(personalTaste) string { return taste })
	})
	if err != nil {
		return api.Response{}, err
	}
	var after personalTaste
	err = r.Read(func(s *api.Scope) error {
		var err error
		after, _, err = tasteOf(s, titleID)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(after), nil
}

func applyTaste(w *api.Writing, titleID string, choice func(personalTaste) string) error {
	current, favourite, err := tasteOf(&w.Scope, titleID)
	if err != nil {
		return err
	}
	taste := choice(current)
	if taste == "" {
		return nil
	}
	if err := recordTasteChoice(w, titleID); err != nil {
		return err
	}
	if taste == "like" && !favourite {
		if _, err := w.Exec("INSERT INTO favorites VALUES (?,?)", w.Profile.ID, titleID); err != nil {
			return err
		}
	}
	if taste != "like" && favourite {
		if _, err := w.Exec("DELETE FROM favorites WHERE profile_id=? AND title_id=?", w.Profile.ID, titleID); err != nil {
			return err
		}
	}
	var signal any = taste
	if taste == "none" {
		signal = nil
	}
	if current.RecommendationSignal == signal {
		return nil
	}
	return writeSignal(w, titleID, signal)
}

func setFavourite(r *api.Request) (api.Response, error) {
	titleID := r.Param("title")
	if err := r.Read(func(s *api.Scope) error {
		_, err := s.TitleRow(titleID)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	input, err := shaped(r, false, favouriteFields)
	if err != nil {
		return api.Response{}, err
	}
	favourite := input.flag("favorite")
	err = r.Write(func(w *api.Writing) error {
		if _, err := w.TitleRow(titleID); err != nil {
			return err
		}
		statement := "DELETE FROM favorites WHERE profile_id=? AND title_id=?"
		if favourite {
			statement = "INSERT OR IGNORE INTO favorites VALUES (?,?)"
		}
		_, err := w.Exec(statement, w.Profile.ID, titleID)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(ok{OK: true}), nil
}
