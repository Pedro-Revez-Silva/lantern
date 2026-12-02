package routes

import (
	"math"
	"slices"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

func (h *seerrRoutes) migrationStatus(r *api.Request) (api.Response, error) {
	var result *jsjson.Object
	err := r.Read(func(s *api.Scope) error {
		if err := metadataAdministrator(s); err != nil {
			return err
		}
		status, config := arrSeerrConfiguration(h.source.env.SeerrImport)
		configuration := seerrObject("state", status.State)
		if status.State == "ready" {
			configuration.Set("jellyfinLinks", config.jellyfinServer != "")
		}
		if problem, ok := status.Problem.Get(); ok {
			configuration.Set("problem", problem)
		}
		m, err := firstRow(s, "SELECT * FROM seerr_migrations WHERE active=1")
		if err != nil {
			return err
		}
		var active any
		if m != nil {
			view, err := h.migrationView(s, m)
			if err != nil {
				return err
			}
			active = view
		}
		rows, err := scanAll(s, "SELECT * FROM seerr_migrations ORDER BY created_at DESC,rowid DESC LIMIT 10")
		if err != nil {
			return err
		}
		recent := make([]any, 0, len(rows))
		for _, row := range rows {
			recent = append(recent, watchRecent(row))
		}
		holds, err := ImportedRequestHoldSummary(s)
		if err != nil {
			return err
		}
		people, err := seerrWaitingHouseholds(s)
		if err != nil {
			return err
		}
		result = seerrObject("configuration", configuration, "active", active, "recent", recent, "holds", holds, "waitingHouseholds", people)
		return nil
	})
	return seerrResponse(200, result), err
}

func seerrWaitingHouseholds(s *api.Scope) ([]any, error) {
	rows, err := scanAll(s, `SELECT v.account_id,v.source_name,v.created_at,a.name account_name,a.username,
		(a.password=v.sentinel AND a.disabled=0) waiting FROM seerr_migration_activations v JOIN accounts a ON a.id=v.account_id
		ORDER BY v.created_at DESC,a.name`)
	if err != nil {
		return nil, err
	}
	out := make([]any, 0, len(rows))
	for _, row := range rows {
		id := scanText(row, "account_id")
		waiting := row["waiting"].Truthy()
		var expiry any
		if waiting {
			invite, err := liveSetupInvitation(s, "account_id", id, s.Now())
			if err != nil {
				return nil, err
			}
			if invite != nil {
				stored, err := firstRow(s, "SELECT expires_at FROM account_setup_invitations WHERE account_id=?", id)
				if err != nil {
					return nil, err
				}
				expiry = stored["expires_at"].JS()
			}
		}
		out = append(out, seerrObject("accountId", id, "accountName", row["account_name"].JS(), "username", row["username"].JS(),
			"sourceName", row["source_name"].JS(), "createdAt", row["created_at"].JS(), "waiting", waiting,
			"setupInvitationExpiresAt", expiry))
	}
	return out, nil
}

func (h *seerrRoutes) readMigrationView(r *api.Request, id string) (*jsjson.Object, error) {
	var view *jsjson.Object
	err := r.Read(func(s *api.Scope) error {
		if err := metadataAdministrator(s); err != nil {
			return err
		}
		m, err := seerrMigrationRow(s, id)
		if err != nil {
			return err
		}
		view, err = h.migrationView(s, m)
		return err
	})
	return view, err
}

func (h *seerrRoutes) migrationViewResponse(r *api.Request, id string, status int) (api.Response, error) {
	view, err := h.readMigrationView(r, id)
	return seerrResponse(status, view), err
}

func (h *seerrRoutes) migrationView(s *api.Scope, m media.Row) (*jsjson.Object, error) {
	state := scanText(m, "state")
	people, err := seerrMigrationPeople(s, m)
	if err != nil {
		return nil, err
	}
	scope := h.migrationScope(m)
	configured, config := arrSeerrConfiguration(h.source.env.SeerrImport)
	var plan []seerrPlannedRequest
	digest := m["reviewed_digest"].JS()
	if state == "review" {
		plan, err = h.planMigration(s, m, nil)
		if err != nil {
			return nil, err
		}
		if configured.State == "ready" && scanText(m, "config_revision") == config.revision {
			digest, err = seerrMigrationDigest(s, m, config, people, plan)
			if err != nil {
				return nil, err
			}
		}
	}
	counts, err := seerrMigrationCounts(s, m, people, plan)
	if err != nil {
		return nil, err
	}
	cursor, err := seerrMigrationCursorOf(m)
	if err != nil {
		return nil, err
	}
	phase := cursor.Phase
	switch {
	case state == "completed":
		phase = "done"
	case phase == "apply":
		phase = "requests-apply"
	}
	progress, err := seerrMigrationProgress(s, m, cursor)
	if err != nil {
		return nil, err
	}
	viewPeople, err := seerrPersonViews(s, m, people, scope, configured.State == "ready")
	if err != nil {
		return nil, err
	}
	profiles, err := seerrProfileChoices(s, scope.instance)
	if err != nil {
		return nil, err
	}
	households, err := seerrHouseholdChoices(s)
	if err != nil {
		return nil, err
	}
	limits, err := jsjson.Parse(scanText(m, "read_limits"))
	if err != nil {
		return nil, err
	}
	view := seerrObject("id", m["id"].JS(), "state", state, "step", m["step"].JS(), "phase", phase,
		"serverName", m["server_name"].JS(), "problem", m["problem"].JS(), "createdAt", m["created_at"].JS(),
		"updatedAt", m["updated_at"].JS(), "completedAt", m["completed_at"].JS(), "digest", digest, "confirmed", m["reviewed_digest"].Truthy(),
		"counts", counts, "progress", progress, "users", viewPeople, "profiles", profiles, "households", households, "readLimits", limits)
	failure, err := seerrMigrationTitleFailure(s, m)
	if err != nil {
		return nil, err
	}
	if failure != nil {
		view.Set("readFailure", failure)
	}
	excluded, err := seerrExcludedTitles(s, m)
	if err != nil {
		return nil, err
	}
	view.Set("excludedTitles", excluded)
	summary, err := seerrMigrationRouteSummary(s, m, false)
	if err != nil {
		return nil, err
	}
	if summary != nil {
		view.Set("routeSummary", summary)
	}
	return view, nil
}

func seerrPersonViews(s *api.Scope, m media.Row, people []media.Row, scope seerrIdentityScope, configured bool) ([]any, error) {
	rows, err := scanAll(s, `SELECT json_extract(data,'$.requestedBy.id') user_id,COUNT(*) n FROM seerr_migration_requests
		WHERE migration_id=? AND data<>'null' GROUP BY 1`, m["id"].JS())
	if err != nil {
		return nil, err
	}
	counts := map[string]int{}
	for _, row := range rows {
		counts[scanText(row, "user_id")] = scanInt(row, "n")
	}
	result := make([]any, 0, len(people))
	for _, person := range people {
		id := scanText(person, "source_user_id")
		raw, err := jsjson.Parse(scanText(person, "decision"))
		if err != nil {
			return nil, err
		}
		d := seerrDecisionFromValue(raw)
		var profile api.Profile
		var access any
		if d.kind == "profile" {
			live, found, err := s.LiveProfile(d.profile)
			if err != nil {
				return nil, err
			}
			if found {
				access, profile = seerrProfileAccess(live), live
			}
		} else if d.newTarget() {
			access = "history-only"
		}
		problem := ""
		if configured && scanText(m, "state") == "review" {
			problem, err = seerrDecisionProblem(s, scope, people, person, d)
			if err != nil {
				return nil, err
			}
		}
		earlier, err := seerrEarlierProfile(s, scope.instance, id)
		if err != nil {
			return nil, err
		}
		notice, err := seerrIdentityNotice(s, scope, person, earlier)
		if err != nil {
			return nil, err
		}
		blocked := seerrCreateBlocked(earlier, scanText(person, "kind"), scanText(person, "jellyfin_user_id"))
		target, err := seerrTargetPreview(s, d, profile)
		if err != nil {
			return nil, err
		}
		result = append(result, seerrObject("sourceUserId", id, "name", person["name"].JS(), "username", person["username"].JS(),
			"kind", person["kind"].JS(), "requests", counts[id], "decision", raw, "proof", person["proof"].JS(),
			"proposedProfileId", person["proposed_profile_id"].JS(), "problem", downloadNullable(problem), "access", access,
			"notice", notice, "canCreate", blocked == "", "createBlocked", downloadNullable(blocked), "target", target))
	}
	return result, nil
}

func seerrMigrationProgress(s *api.Scope, m media.Row, c seerrMigrationCursor) (*jsjson.Object, error) {
	id := m["id"].JS()
	var total any
	done := 0
	var row media.Row
	var err error
	switch scanText(m, "state") {
	case "reading":
		if c.Phase == "titles" {
			row, err = firstRow(s, "SELECT COUNT(*) n,SUM(state<>'wanted') d FROM seerr_migration_titles WHERE migration_id=?", id)
		} else {
			done, total = c.Skip, c.Total
		}
	case "applying", "completed":
		row, err = firstRow(s, "SELECT COUNT(*) n,SUM(outcome<>'import' OR applied_at IS NOT NULL) d FROM seerr_migration_requests WHERE migration_id=?", id)
	}
	if err != nil {
		return nil, err
	}
	if row != nil {
		total, done = row["n"].JS(), scanInt(row, "d")
	}
	return seerrObject("done", done, "total", total), nil
}

func seerrOutcomeImports(outcome string) bool { return outcome == "import" || outcome == "imported" }

func seerrReviewedHistoryOnly(row media.Row) (bool, error) {
	if !seerrOutcomeImports(scanText(row, "outcome")) {
		return false, nil
	}
	plan, err := seerrReviewed(row)
	return plan != nil && plan.Access == "history-only", err
}

func seerrMigrationCounts(s *api.Scope, m media.Row, people []media.Row, plan []seerrPlannedRequest) (*jsjson.Object, error) {
	mapped := 0
	for _, p := range people {
		d, err := seerrDecisionOf(p)
		if err != nil {
			return nil, err
		}
		if d.kind != "skip" {
			mapped++
		}
	}
	counts := map[string]int{}
	size, historyOnly, newTitles := len(plan), 0, 0
	if plan != nil {
		seen := map[seerrWatchItem]bool{}
		for _, p := range plan {
			counts[p.outcome]++
			if p.outcome != "import" {
				continue
			}
			if p.access == "history-only" {
				historyOnly++
			}
			if p.newTitle != nil {
				seen[seerrWatchItem{p.newTitle.Kind, p.newTitle.TMDB}] = true
			}
		}
		newTitles = len(seen)
	} else {
		rows, err := scanAll(s, "SELECT outcome,reviewed_plan FROM seerr_migration_requests WHERE migration_id=? ORDER BY position", m["id"].JS())
		if err != nil {
			return nil, err
		}
		size = len(rows)
		for _, row := range rows {
			counts[scanText(row, "outcome")]++
			history, err := seerrReviewedHistoryOnly(row)
			if err != nil {
				return nil, err
			}
			if history {
				historyOnly++
			}
		}
		newTitles, err = bindingCount(s, "SELECT COUNT(*) n FROM seerr_imported_titles WHERE migration_id=?", m["id"].JS())
		if err != nil {
			return nil, err
		}
	}
	importing := counts["import"] + counts["imported"]
	already, earlier := counts["already-in-lantern"], counts["imported-earlier"]
	return seerrObject("users", len(people), "mappedUsers", mapped, "requests", size, "toImport", importing,
		"newTitles", newTitles, "alreadyInLantern", already, "importedEarlier", earlier, "refused", size-importing-already-earlier, "historyOnly", historyOnly), nil
}

func seerrMigrationRouteSummary(s *api.Scope, m media.Row, published bool) (*jsjson.Object, error) {
	query := "SELECT route FROM seerr_migration_requests WHERE migration_id=? AND data<>'null'"
	if published {
		query = "SELECT route_state FROM seerr_request_imports WHERE migration_id=? AND outcome='imported'"
	}
	rows, err := scanAll(s, query, m["id"].JS())
	if err != nil {
		return nil, err
	}
	counts := map[string]int{}
	for _, row := range rows {
		if published {
			state := scanText(row, "route_state")
			if state == "" {
				state = "not-recorded"
			}
			counts[state]++
			continue
		}
		raw := scanText(row, "route")
		if raw == "" {
			counts["not-recorded"]++
			continue
		}
		parsed, err := jsjson.Parse(raw)
		if err != nil {
			return nil, err
		}
		fields, ok := arrValue(parsed, "fields").(*jsjson.Object)
		if !ok {
			return nil, api.ErrUnproven
		}
		counts[seerrStoredRouteState(fields)]++
	}
	if counts["not-recorded"] == len(rows) {
		return nil, nil
	}
	return seerrObject("recorded", counts["recorded"], "malformed", counts["malformed"], "incomplete", counts["incomplete"],
		"noChoice", counts["no-choice"], "notRecorded", counts["not-recorded"]), nil
}

func (h *seerrRoutes) migrationRequests(r *api.Request, id string) (api.Response, error) {
	var page *jsjson.Object
	err := r.Read(func(s *api.Scope) error {
		if err := metadataAdministrator(s); err != nil {
			return err
		}
		m, err := seerrMigrationRow(s, id)
		if err != nil {
			return err
		}
		n := api.Number(watchValue(r, "offset", "0"))
		if n != math.Trunc(n) || n < 0 || n > 10_000 {
			return api.Fail(400, "Choose a valid page.")
		}
		filter := watchValue(r, "filter", "all")
		if !slices.Contains([]string{"all", "import", "refused"}, filter) {
			return api.Fail(400, "Choose a valid filter.")
		}
		people, err := seerrMigrationPeople(s, m)
		if err != nil {
			return err
		}
		names := map[string]any{}
		for _, person := range people {
			names[scanText(person, "source_user_id")] = person["name"].JS()
		}
		stored := map[string]media.Row{}
		if state := scanText(m, "state"); state != "review" && state != "reading" {
			rows, err := seerrMigrationRequestRows(s, m, nil)
			if err != nil {
				return err
			}
			for _, row := range rows {
				stored[scanText(row, "source_request_id")] = row
			}
		}
		plan, err := h.planMigration(s, m, nil)
		if err != nil {
			return err
		}
		offset, total := int(n), 0
		items := []any{}
		for _, p := range plan {
			if p.request == nil {
				continue
			}
			row := stored[p.id]
			outcome := p.outcome
			if actual := scanText(row, "outcome"); actual != "" {
				outcome = actual
			}
			imports := seerrOutcomeImports(outcome)
			if (filter == "import" && !imports) || (filter == "refused" && imports) {
				continue
			}
			total++
			if total <= offset || total > offset+100 {
				continue
			}
			item, err := seerrMigrationRequestView(p, row, names, outcome)
			if err != nil {
				return err
			}
			items = append(items, item)
		}
		page = seerrObject("items", items, "total", total, "offset", offset)
		return nil
	})
	return seerrResponse(200, page), err
}

func seerrMigrationRequestView(p seerrPlannedRequest, stored media.Row, names map[string]any, outcome string) (*jsjson.Object, error) {
	r := p.request
	person := func(id string) *jsjson.Object {
		name := names[id]
		if name == nil {
			name = "Seerr person " + id
		}
		return seerrObject("sourceUserId", id, "name", name)
	}
	var reviewer any
	if r.ModifiedBy != nil {
		reviewer = person(r.ModifiedBy.ID)
	}
	detail := stored["detail"].JS()
	if detail == nil {
		detail = downloadNullable(p.detail)
	}
	historyOnly := p.outcome == "import" && p.access == "history-only"
	if stored != nil {
		value, err := seerrReviewedHistoryOnly(stored)
		if err != nil {
			return nil, err
		}
		historyOnly = value
	}
	return seerrObject("sourceRequestId", p.id, "kind", r.Kind, "tmdbId", r.TMDB, "titleName", p.titleName, "year", p.year,
		"titleId", downloadNullable(p.title), "newTitle", p.newTitle != nil, "requester", person(r.RequestedBy.ID), "reviewer", reviewer,
		"status", r.Status, "quality", r.Quality, "seasons", r.Seasons, "missingSeasons", p.missing, "requestedAt", r.CreatedAt,
		"updatedAt", r.UpdatedAt, "sourceAvailability", r.Availability, "outcome", outcome, "detail", detail, "historyOnly", historyOnly), nil
}
