package routes

import (
	"errors"
	"fmt"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/store"
)

func addSeerrReadLimit(w *api.Writing, m media.Row, note string) error {
	raw, err := jsjson.Parse(scanText(m, "read_limits"))
	if err != nil {
		return err
	}
	limits, ok := raw.([]any)
	if !ok {
		return api.ErrUnproven
	}
	for _, existing := range limits {
		if existing == note {
			return nil
		}
	}
	_, err = w.Exec("UPDATE seerr_migrations SET read_limits=? WHERE id=?", seerrJSON(append(limits, note)), m["id"].JS())
	return err
}

func (h *seerrRoutes) readMigrationPeople(r *api.Request, m media.Row, c seerrMigrationCursor, config arrSeerrConfig) (seerrPreparedStep, error) {
	if c.Skip >= 2000 {
		return seerrPreparedStep{"Read the people Lantern can review in one move.", func(w *api.Writing, m media.Row) (seerrMigrationCursor, string, error) {
			return seerrMigrationCursor{Phase: "requests"}, "", addSeerrReadLimit(w, m,
				"Only the first 2000 Seerr people were listed; requesters are still read with their requests.")
		}}, nil
	}
	page, err := h.source.sourceSeerrUsers(r.Context(), config, c.Skip)
	if err != nil {
		return seerrPreparedStep{}, err
	}
	if c.Total != nil && *c.Total != page.total {
		return seerrRestartRead(c, "people", []string{"seerr_migration_users"}), nil
	}
	message := fmt.Sprintf("Read %d of %d Seerr people.", min(c.Skip+page.count, page.total), page.total)
	return seerrPreparedStep{message, func(w *api.Writing, m media.Row) (seerrMigrationCursor, string, error) {
		scope := seerrScopeOf(config)
		for _, user := range page.users {
			if err := upsertSeerrPerson(w, m, scope, user); err != nil {
				return c, "", err
			}
		}
		if page.unreadable != 0 {
			if err := addSeerrReadLimit(w, m, "Some Seerr people could not be read and are not listed."); err != nil {
				return c, "", err
			}
		}
		return advanceSeerrPage(c, page.count, page.total, "requests"), "", nil
	}}, nil
}

func seerrRestartRead(c seerrMigrationCursor, kind string, tables []string) seerrPreparedStep {
	return seerrPreparedStep{"Seerr’s " + kind + " changed while reading; reading them again.", func(w *api.Writing, m media.Row) (seerrMigrationCursor, string, error) {
		if c.Restarts >= 3 {
			return c, "stale", nil
		}
		for _, table := range tables {
			if _, err := w.Exec("DELETE FROM "+table+" WHERE migration_id=?", m["id"].JS()); err != nil {
				return c, "", err
			}
		}
		return seerrMigrationCursor{Phase: c.Phase, Restarts: c.Restarts + 1}, "", nil
	}}
}

func advanceSeerrPage(c seerrMigrationCursor, count, total int, next string) seerrMigrationCursor {
	c.Skip += count
	if c.Skip >= total || count == 0 {
		return seerrMigrationCursor{Phase: next}
	}
	c.Total = &total
	return c
}

func upsertSeerrPerson(w *api.Writing, m media.Row, scope seerrIdentityScope, user seerrUserSource) error {
	s := &w.Scope
	id := m["id"].JS()
	fingerprint := arrHash(user)
	proof, profile, err := seerrUserProposal(s, scope, user)
	if err != nil {
		return err
	}
	existing, err := firstRow(s, "SELECT fingerprint FROM seerr_migration_users WHERE migration_id=? AND source_user_id=?", id, user.ID)
	if err != nil {
		return err
	}
	if existing != nil {
		prior := scanText(existing, "fingerprint")
		if prior == fingerprint {
			return nil
		}
		_, err = w.Exec(`UPDATE seerr_migration_users SET name=?,username=?,kind=?,jellyfin_user_id=?,fingerprint=?,proof=?,proposed_profile_id=? WHERE migration_id=? AND source_user_id=?`,
			user.Name, user.Username, user.Kind, user.JellyfinUserID, arrHash([]any{prior, fingerprint}), downloadNullable(proof), downloadNullable(profile), id, user.ID)
		return err
	}
	decision := seerrUserDecision{kind: "skip"}
	if profile != "" {
		users, err := seerrMigrationPeople(s, m)
		if err != nil {
			return err
		}
		candidate := seerrUserDecision{kind: "profile", profile: profile}
		var userID store.Value
		if err := userID.Scan(user.ID); err != nil {
			return err
		}
		problem, err := seerrDecisionProblem(s, scope, users, media.Row{"source_user_id": userID}, candidate)
		if err != nil {
			return err
		}
		if problem == "" {
			decision = candidate
		}
	}
	_, err = w.Exec(`INSERT INTO seerr_migration_users (migration_id,source_user_id,name,username,kind,jellyfin_user_id,fingerprint,proof,proposed_profile_id,decision)
		VALUES (?,?,?,?,?,?,?,?,?,?)`, id, user.ID, user.Name, user.Username, user.Kind, user.JellyfinUserID, fingerprint,
		downloadNullable(proof), downloadNullable(profile), seerrJSON(decision.object()))
	return err
}

func (h *seerrRoutes) readMigrationRequests(r *api.Request, m media.Row, c seerrMigrationCursor, config arrSeerrConfig) (seerrPreparedStep, error) {
	if c.Skip >= 10_000 {
		return seerrPreparedStep{"Read the requests Lantern can review in one move.", func(w *api.Writing, m media.Row) (seerrMigrationCursor, string, error) {
			return seerrMigrationCursor{Phase: "titles"}, "", addSeerrReadLimit(w, m,
				"Only the first 10000 Seerr requests were read; start another move for the rest after this one.")
		}}, nil
	}
	page, err := h.source.sourceSeerrRequests(r.Context(), config, c.Skip)
	if err != nil {
		return seerrPreparedStep{}, err
	}
	if c.Total != nil && *c.Total != page.total {
		return seerrRestartRead(c, "requests", []string{"seerr_migration_requests", "seerr_migration_titles"}), nil
	}
	message := fmt.Sprintf("Read %d of %d Seerr requests.", min(c.Skip+page.count, page.total), page.total)
	return seerrPreparedStep{message, func(w *api.Writing, m media.Row) (seerrMigrationCursor, string, error) {
		next := advanceSeerrPage(c, page.count, page.total, "titles")
		return next, "", commitSeerrRequestsPage(w, m, page, c.Skip, seerrScopeOf(config))
	}}, nil
}

func commitSeerrRequestsPage(w *api.Writing, m media.Row, page seerrRequestPage, position int, scope seerrIdentityScope) error {
	id := m["id"].JS()
	seen := map[seerrWatchItem]bool{}
	for _, request := range page.requests {
		if err := upsertSeerrPerson(w, m, scope, request.RequestedBy); err != nil {
			return err
		}
		if request.ModifiedBy != nil {
			if err := upsertSeerrPerson(w, m, scope, *request.ModifiedBy); err != nil {
				return err
			}
		}
		route := page.routes[request.ID]
		if _, err := w.Exec(`INSERT INTO seerr_migration_requests (migration_id,source_request_id,position,fingerprint,data,route,route_digest) VALUES (?,?,?,?,?,?,?)
			ON CONFLICT(migration_id,source_request_id) DO UPDATE SET fingerprint=excluded.fingerprint,data=excluded.data,route=excluded.route,route_digest=excluded.route_digest`,
			id, request.ID, position, arrHash(request), seerrJSON(request), route.canonical, route.digest); err != nil {
			return err
		}
		position++
	}
	for _, request := range page.unreadable {
		if _, err := w.Exec(`INSERT INTO seerr_migration_requests (migration_id,source_request_id,position,fingerprint,data) VALUES (?,?,?,'','null')
			ON CONFLICT(migration_id,source_request_id) DO NOTHING`, id, request, position); err != nil {
			return err
		}
		position++
	}
	if page.count > len(page.requests)+len(page.unreadable) {
		if err := addSeerrReadLimit(w, m, "Some Seerr requests had no readable number and are not listed."); err != nil {
			return err
		}
	}
	for _, request := range page.requests {
		key := seerrWatchItem{request.Kind, request.TMDB}
		if seen[key] {
			continue
		}
		seen[key] = true
		if _, err := w.Exec("INSERT OR IGNORE INTO seerr_migration_titles (migration_id,kind,tmdb_id,state) VALUES (?,?,?,'wanted')", id, key.kind, key.id); err != nil {
			return err
		}
	}
	return nil
}

type seerrMigrationDescription struct {
	key    seerrWatchItem
	detail seerrTitleDescription
	native bool
}

func (h *seerrRoutes) readMigrationTitles(r *api.Request, m media.Row, c seerrMigrationCursor, config arrSeerrConfig) (seerrPreparedStep, error) {
	var wanted []seerrMigrationDescription
	var described int
	err := r.Read(func(s *api.Scope) error {
		id := m["id"].JS()
		rows, err := scanAll(s, "SELECT kind,tmdb_id FROM seerr_migration_titles WHERE migration_id=? AND state='wanted' ORDER BY kind,tmdb_id LIMIT 10", id)
		if err != nil || len(rows) == 0 {
			return err
		}
		described, err = bindingCount(s, "SELECT COUNT(*) n FROM seerr_migration_titles WHERE migration_id=? AND state='described'", id)
		if err != nil {
			return err
		}
		identities, err := h.seerrExactIdentities(s)
		if err != nil {
			return err
		}
		for _, row := range rows {
			key := seerrWatchItem{scanText(row, "kind"), scanInt(row, "tmdb_id")}
			known := len(identities[watchItemKey(key.kind, key.id)]) != 0
			if !known {
				known, err = present(s.QueryRow("SELECT 1 FROM seerr_imported_titles WHERE instance_id=? AND kind=? AND tmdb_id=?", m["instance_id"].JS(), key.kind, key.id))
				if err != nil {
					return err
				}
			}
			wanted = append(wanted, seerrMigrationDescription{key: key, native: known})
		}
		return nil
	})
	if err != nil {
		return seerrPreparedStep{}, err
	}
	if len(wanted) == 0 {
		return seerrPreparedStep{"Ready to review.", func(*api.Writing, media.Row) (seerrMigrationCursor, string, error) {
			c.Phase = "review"
			return c, "review", nil
		}}, nil
	}
	budget := 1000 - described
	for index, result := range wanted {
		if result.native || budget <= 0 {
			continue
		}
		budget--
		detail, err := h.source.sourceSeerrTitle(r.Context(), config, result.key.kind, result.key.id, false)
		if err != nil {
			var failure *seerrSourceError
			if errors.As(err, &failure) {
				if err := recordSeerrTitleFailure(r, m, result.key, failure, wanted[:index], config); err != nil {
					return seerrPreparedStep{}, err
				}
			}
			return seerrPreparedStep{}, err
		}
		wanted[index].detail = detail
	}
	return seerrPreparedStep{fmt.Sprintf("Read %d titles Lantern does not have yet.", len(wanted)), func(w *api.Writing, m media.Row) (seerrMigrationCursor, string, error) {
		if err := commitSeerrDescriptions(w, m, wanted, budget); err != nil {
			return c, "", err
		}
		if len(wanted) < 10 {
			c.Phase = "review"
			return c, "review", nil
		}
		return c, "", nil
	}}, nil
}

func commitSeerrDescriptions(w *api.Writing, m media.Row, results []seerrMigrationDescription, budget int) error {
	id := m["id"].JS()
	now := w.Now()
	limited := false
	for _, r := range results {
		state := "unavailable"
		var provider, imdb, tvdb, tvdbState, hash any
		switch {
		case r.native:
			state = "native"
		case r.detail.provider != nil:
			state = "described"
			provider, imdb, tvdb = seerrJSON(r.detail.provider), r.detail.imdb, r.detail.tvdb
			hash = digestText(provider.(string))
			if tvdb != nil {
				disputed, err := seerrOtherTVDB(&w.Scope, m, r.key.id, tvdb)
				if err != nil {
					return err
				}
				tvdbState = "validated"
				if disputed != nil {
					tvdbState = "disputed"
				}
			}
		default:
			limited = limited || budget <= 0
		}
		if _, err := w.Exec(`UPDATE seerr_migration_titles SET state=?,provider=?,fingerprint=?,tvdb_id=?,tvdb_state=?,imdb_id=?
			WHERE migration_id=? AND kind=? AND tmdb_id=? AND state='wanted'`, state, provider, hash, tvdb, tvdbState, imdb, id, r.key.kind, r.key.id); err != nil {
			return err
		}
		if err := recoverSeerrTitle(w, id, r.key, now); err != nil {
			return err
		}
	}
	if limited {
		return addSeerrReadLimit(w, m, "Only 1000 new titles can be described in one move.")
	}
	return nil
}

func seerrOtherTVDB(s *api.Scope, m media.Row, tmdb int, tvdb any) (any, error) {
	row, err := firstRow(s, `SELECT MIN(json_extract(data,'$.tvdbId')) other FROM seerr_migration_requests WHERE migration_id=? AND data<>'null'
		AND json_extract(data,'$.kind')='series' AND json_extract(data,'$.tmdbId')=?
		AND json_type(data,'$.tvdbId')='integer' AND json_extract(data,'$.tvdbId') BETWEEN 1 AND 2147483647
		AND json_extract(data,'$.tvdbId')<>?`, m["id"].JS(), tmdb, tvdb)
	return row["other"].JS(), err
}
