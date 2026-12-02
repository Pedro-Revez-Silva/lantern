package routes

import (
	"strconv"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

const seerrFailureChanged = "This title’s failure changed since you looked at it. Refresh the move and review it again."

func seerrTitleFailure(s *api.Scope, id any, key seerrWatchItem) (media.Row, error) {
	return firstRow(s, "SELECT * FROM seerr_migration_read_failures WHERE migration_id=? AND title_kind=? AND tmdb_id=?", id, key.kind, key.id)
}

func recoverSeerrTitle(w *api.Writing, migrationID any, key seerrWatchItem, now int64) error {
	rev := arrHash([]any{migrationID, key.kind, key.id, "recovered", now})
	_, err := w.Exec(`UPDATE seerr_migration_read_failures SET state='recovered',server_errors=0,revision=?,last_at=?
		WHERE migration_id=? AND title_kind=? AND tmdb_id=? AND state='failing'`, rev, now, migrationID, key.kind, key.id)
	return err
}

func seerrReadingTitles(m media.Row, step int) (bool, error) {
	if !m["active"].Truthy() || scanText(m, "state") != "reading" || scanInt(m, "step") != step {
		return false, nil
	}
	cursor, err := seerrMigrationCursorOf(m)
	return cursor.Phase == "titles", err
}

func recordSeerrTitleFailure(r *api.Request, m media.Row, key seerrWatchItem, f *seerrSourceError, read []seerrMigrationDescription, config arrSeerrConfig) error {
	return r.Write(func(w *api.Writing) error {
		if err := metadataAdministrator(&w.Scope); err != nil {
			return nil
		}
		id := scanText(m, "id")
		current, err := seerrMigrationRow(&w.Scope, id)
		if err != nil {
			return err
		}
		step := scanInt(m, "step")
		reading, err := seerrReadingTitles(current, step)
		if err != nil || !reading || !seerrConfigMatches(current, config) {
			return err
		}
		now := w.Now()
		for _, done := range read {
			if err := recoverSeerrTitle(w, id, done.key, now); err != nil {
				return err
			}
		}
		previous, err := seerrTitleFailure(&w.Scope, id, key)
		if err != nil || scanText(previous, "state") == "excluded" {
			return err
		}
		serverError := f.kind == "server-error"
		if previous == nil && !serverError {
			return nil
		}
		repeats := 0
		if serverError {
			repeats = 1
			if scanText(previous, "state") == "failing" && scanText(previous, "last_kind") == "server-error" {
				repeats += scanInt(previous, "server_errors")
			}
		}
		attempts := scanInt(previous, "attempts") + 1
		revision := arrHash([]any{id, key.kind, key.id, step + 1, attempts, f.kind, now})
		if previous != nil {
			_, err = w.Exec(`UPDATE seerr_migration_read_failures SET step=?,state='failing',last_kind=?,last_status=?,
				server_errors=?,attempts=?,revision=?,last_at=? WHERE migration_id=? AND title_kind=? AND tmdb_id=?`,
				step+1, f.kind, f.status, repeats, attempts, revision, now, id, key.kind, key.id)
			return err
		}
		_, err = w.Exec(`INSERT INTO seerr_migration_read_failures (migration_id,title_kind,tmdb_id,step,state,last_kind,last_status,server_errors,
			attempts,revision,first_at,last_at) VALUES (?,?,?,?,'failing',?,?,?,?,?,?,?)`,
			id, key.kind, key.id, step+1, f.kind, f.status, repeats, attempts, revision, now, now)
		return err
	})
}

func seerrAffectedRequests(s *api.Scope, id any, kind string, tmdb int) (int, error) {
	return bindingCount(s, `SELECT COUNT(*) n FROM seerr_migration_requests WHERE migration_id=? AND data<>'null'
		AND json_extract(data,'$.kind')=? AND json_extract(data,'$.tmdbId')=?`, id, kind, tmdb)
}

func seerrExclusionProblem(s *api.Scope, m, f media.Row, revision string) (string, error) {
	step := scanInt(m, "step")
	active, err := seerrReadingTitles(m, step)
	if err != nil {
		return "", err
	}
	switch {
	case !active:
		return "This move is no longer reading titles from Seerr.", nil
	case scanText(f, "state") != "failing" || scanInt(f, "step") != step+1:
		return watchNotFailing, nil
	case scanText(f, "revision") != revision:
		return seerrFailureChanged, nil
	case scanText(f, "last_kind") != "server-error" || scanInt(f, "server_errors") < 2:
		return "Only a title whose Seerr server error repeated after trying again can be left out.", nil
	}
	wanted, err := present(s.QueryRow(`SELECT 1 FROM seerr_migration_titles
		WHERE migration_id=? AND kind=? AND tmdb_id=? AND state='wanted'`, m["id"].JS(), f["title_kind"].JS(), f["tmdb_id"].JS()))
	if err == nil && !wanted {
		return seerrFailureChanged, nil
	}
	return "", err
}

func seerrMigrationTitleFailure(s *api.Scope, m media.Row) (*jsjson.Object, error) {
	step := scanInt(m, "step")
	reading, err := seerrReadingTitles(m, step)
	if err != nil || !reading {
		return nil, err
	}
	row, err := firstRow(s, `SELECT * FROM seerr_migration_read_failures WHERE migration_id=? AND state='failing' AND step=?
		ORDER BY last_at DESC,rowid DESC LIMIT 1`, m["id"].JS(), step+1)
	if err != nil || row == nil {
		return nil, err
	}
	kind, tmdb := scanText(row, "title_kind"), scanInt(row, "tmdb_id")
	affected, err := seerrAffectedRequests(s, m["id"].JS(), kind, tmdb)
	if err != nil {
		return nil, err
	}
	problem, err := seerrExclusionProblem(s, m, row, scanText(row, "revision"))
	if err != nil {
		return nil, err
	}
	return seerrObject("title", seerrObject("kind", kind, "tmdbId", tmdb), "kind", row["last_kind"].JS(),
		"status", row["last_status"].JS(), "serverErrors", row["server_errors"].JS(), "attempts", row["attempts"].JS(),
		"firstAt", row["first_at"].JS(), "lastAt", row["last_at"].JS(), "requests", affected,
		"revision", row["revision"].JS(), "canContinueWithout", problem == ""), nil
}

func seerrExcludedTitles(s *api.Scope, m media.Row) ([]any, error) {
	rows, err := scanAll(s, `SELECT * FROM seerr_migration_read_failures WHERE migration_id=? AND state='excluded'
		ORDER BY title_kind,tmdb_id`, m["id"].JS())
	if err != nil {
		return nil, err
	}
	out := make([]any, 0, len(rows))
	for _, row := range rows {
		kind, tmdb := scanText(row, "title_kind"), scanInt(row, "tmdb_id")
		affected, err := seerrAffectedRequests(s, m["id"].JS(), kind, tmdb)
		if err != nil {
			return nil, err
		}
		out = append(out, seerrObject("title", seerrObject("kind", kind, "tmdbId", tmdb), "requests", affected,
			"serverErrors", row["server_errors"].JS(), "decidedAt", row["decided_at"].JS()))
	}
	return out, nil
}

func (h *seerrRoutes) excludeMigrationTitle(r *api.Request, id, kind, tmdb string) (api.Response, error) {
	revision, err := watchReviewInput(r, "revision")
	if err != nil {
		return api.Response{}, err
	}
	if (kind != "movie" && kind != "series") || !seerrSourceID.MatchString(tmdb) {
		return api.Response{}, api.Fail(404, watchNotFailing)
	}
	number, _ := strconv.Atoi(tmdb)
	key := seerrWatchItem{kind, number}
	var m media.Row
	var duplicate bool
	err = r.Read(func(s *api.Scope) error {
		var err error
		m, err = seerrMigrationRow(s, id)
		if err != nil {
			return err
		}
		failure, err := seerrTitleFailure(s, id, key)
		if err != nil {
			return err
		}
		duplicate = scanText(failure, "state") == "excluded" && scanText(failure, "revision") == revision
		if duplicate {
			return nil
		}
		return checkSeerrExclusion(s, m, failure, revision)
	})
	if err != nil {
		return api.Response{}, err
	}
	if duplicate {
		return h.migrationDuplicateResponse(r, id, true)
	}
	release, err := lockSeerrMove(&h.migrationRunning, id)
	if err != nil {
		return api.Response{}, err
	}
	defer release()
	config, err := h.readyMigration(r, m)
	if err != nil {
		return api.Response{}, err
	}
	if _, err := h.pinMigration(r, m, config); err != nil {
		return api.Response{}, err
	}
	err = r.Write(func(w *api.Writing) error {
		if err := metadataAdministrator(&w.Scope); err != nil {
			return err
		}
		m, err := seerrMigrationRow(&w.Scope, id)
		if err != nil {
			return err
		}
		if !seerrConfigMatches(m, config) {
			return api.Fail(409, watchStale)
		}
		failure, err := seerrTitleFailure(&w.Scope, id, key)
		if err != nil {
			return err
		}
		if err := checkSeerrExclusion(&w.Scope, m, failure, revision); err != nil {
			return err
		}
		if _, err := w.Exec(`UPDATE seerr_migration_titles SET state='unavailable',provider=NULL,fingerprint=NULL
			WHERE migration_id=? AND kind=? AND tmdb_id=? AND state='wanted'`, id, key.kind, key.id); err != nil {
			return err
		}
		now := w.Now()
		if _, err := w.Exec(`UPDATE seerr_migration_read_failures SET state='excluded',decided_by=?,decided_at=?
			WHERE migration_id=? AND title_kind=? AND tmdb_id=? AND revision=?`, w.Profile.ID, now, id, key.kind, key.id, revision); err != nil {
			return err
		}
		_, err = w.Exec("UPDATE seerr_migrations SET updated_at=? WHERE id=?", now, id)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return h.migrationDuplicateResponse(r, id, false)
}

func checkSeerrExclusion(s *api.Scope, m, failure media.Row, revision string) error {
	problem, err := seerrExclusionProblem(s, m, failure, revision)
	if err == nil && problem != "" {
		return api.Fail(409, problem)
	}
	return err
}

func (h *seerrRoutes) migrationDuplicateResponse(r *api.Request, id string, duplicate bool) (api.Response, error) {
	view, err := h.readMigrationView(r, id)
	return seerrResponse(200, seerrObject("duplicate", duplicate, "migration", view)), err
}
