package routes

import (
	"database/sql"
	"errors"
	"strings"

	"lantern/internal/api"
	"lantern/internal/store"
)

var watchlistTables = []store.Table{
	{Name: "watchlist", Columns: []string{"profile_id", "title_id"}},
	{Name: "watch_later_native_events", Columns: []string{"seq", "profile_id", "title_id", "saved", "at"}},
	{Name: "titles", Columns: []string{"id", "name", "age_rating"}},
	{Name: "files", Columns: []string{"title_id", "library_id"}},
}

var watchLaterFields = []api.Field{{Name: "saved", Check: api.Boolean()}}

type ok struct {
	OK bool `json:"ok"`
}

type watchLater struct {
	Saved bool `json:"saved"`
}

func saved(s *api.Scope, titleID string) (bool, error) {
	return present(s.QueryRow("SELECT title_id FROM watchlist WHERE profile_id=? AND title_id=?", s.Profile.ID, titleID))
}

func tablePresent(w recordingQueries, name string) (bool, error) {
	var found any
	err := w.QueryRow("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

func recordWatchLater(w *api.Writing, titleID string, keep bool) error {
	now := w.Now()
	if _, err := w.Exec("INSERT INTO watch_later_native_events (profile_id,title_id,saved,at) VALUES (?,?,?,?)", w.Profile.ID, titleID, flag(keep), now); err != nil {
		return err
	}
	owned, err := tablePresent(w, "seerr_watch_later_ownership")
	if err != nil || !owned {
		return err
	}
	aliases, err := watchLaterAliases(w, titleID)
	if err != nil {
		return err
	}
	args := append([]any{now, w.Profile.ID}, aliases...)
	_, err = w.Exec("UPDATE seerr_watch_later_ownership SET state='released',updated_at=?\n     WHERE profile_id=? AND title_id IN ("+strings.TrimSuffix(strings.Repeat("?,", len(aliases)), ",")+") AND state='owned'", args...)
	return err
}

func watchLaterAliases(w recordingQueries, titleID string) ([]any, error) {
	aliases := []any{titleID}
	redirects, err := tablePresent(w, "title_redirects")
	if err != nil || !redirects {
		return aliases, err
	}
	rows, err := w.Query("SELECT old_id FROM title_redirects WHERE title_id=? ORDER BY old_id", titleID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var old store.Value
		if err := rows.Scan(&old); err != nil {
			return nil, err
		}
		aliases = append(aliases, api.JSString(old.JS()))
	}
	return aliases, rows.Err()
}

func nativeWatchLaterChanged(q recordingQueries, profileID, titleID string, after int) (bool, error) {
	exists, err := tablePresent(q, "watch_later_native_events")
	if err != nil || !exists {
		return false, err
	}
	aliases, err := watchLaterAliases(q, titleID)
	if err != nil {
		return false, err
	}
	args := append([]any{profileID, after}, aliases...)
	return present(q.QueryRow("SELECT 1 FROM watch_later_native_events WHERE profile_id=? AND seq>? AND title_id IN ("+
		strings.TrimSuffix(strings.Repeat("?,", len(aliases)), ",")+") LIMIT 1", args...))
}

func latestWatchLaterSeq(q recordingQueries) (int64, error) {
	var seq int64
	err := q.QueryRow("SELECT COALESCE(MAX(seq),0) FROM watch_later_native_events").Scan(&seq)
	return seq, err
}

func toggleWatchlist(r *api.Request) (api.Response, error) {
	titleID := r.Param("title")
	err := r.Write(func(w *api.Writing) error {
		if _, err := w.TitleRow(titleID); err != nil {
			return err
		}
		present, err := saved(&w.Scope, titleID)
		if err != nil {
			return err
		}
		if present {
			if _, err := w.Exec("DELETE FROM watchlist WHERE profile_id=? AND title_id=?", w.Profile.ID, titleID); err != nil {
				return err
			}
		} else if _, err := w.Exec("INSERT INTO watchlist VALUES (?,?)", w.Profile.ID, titleID); err != nil {
			return err
		}
		return recordWatchLater(w, titleID, !present)
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(ok{OK: true}), nil
}

func setWatchLater(r *api.Request) (api.Response, error) {
	body, err := r.ReadJSON()
	if err != nil {
		return api.Response{}, err
	}
	input, err := api.StrictShape(body, watchLaterFields...)
	if err != nil {
		return api.Response{}, err
	}
	value, _ := input.Get("saved")
	keep := value.(bool)
	titleID := r.Param("title")
	err = r.Write(func(w *api.Writing) error {
		if _, err := w.TitleRow(titleID); err != nil {
			return err
		}
		statement := "DELETE FROM watchlist WHERE profile_id=? AND title_id=?"
		if keep {
			statement = "INSERT OR IGNORE INTO watchlist VALUES (?,?)"
		}
		if _, err := w.Exec(statement, w.Profile.ID, titleID); err != nil {
			return err
		}
		return recordWatchLater(w, titleID, keep)
	})
	if err != nil {
		return api.Response{}, err
	}
	var result watchLater
	err = r.Read(func(s *api.Scope) error {
		var err error
		result.Saved, err = saved(s, titleID)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(result), nil
}
