package routes

import (
	"fmt"
	"net/http"
	"slices"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/store"
)

const ArrGroup = "arr"

var arrRouteTables = []store.Table{
	{Name: "arr_targets", Columns: []string{"id", "config_revision", "fingerprint", "facts"}},
	{Name: "arr_routes", Columns: []string{"target_id", "translation", "digest"}},
	{Name: "arr_route_events", Columns: []string{"id", "action"}},
	{Name: "arr_submissions", Columns: []string{"id", "proof", "proof_policy", "claim_until"}},
	{Name: "arr_submission_events", Columns: []string{"id", "submission_id"}},
	{Name: "arr_series_targets", Columns: []string{"id", "config_revision", "fingerprint", "facts"}},
	{Name: "arr_series_routes", Columns: []string{"target_id", "translation", "digest"}},
	{Name: "arr_series_route_events", Columns: []string{"id", "action"}},
	{Name: "arr_series_submissions", Columns: []string{"id", "scope", "phase", "claim_until"}},
	{Name: "arr_series_events", Columns: []string{"id", "submission_id"}},
	{Name: "arr_series_episodes", Columns: []string{"submission_id", "episode_id", "proof_policy"}},
}

func (a *arrRoutes) administration() []api.Route {
	routes := []api.Route{
		{Method: http.MethodGet, Path: "manage/arr", Tables: arrRouteTables, Handle: a.status},
		{Method: http.MethodPost, Path: "manage/arr/routes/review", Handle: func(r *api.Request) (api.Response, error) { return a.reviewRoute(r, false) }},
		{Method: http.MethodPost, Path: "manage/arr/routes/confirm", Handle: func(r *api.Request) (api.Response, error) { return a.reviewRoute(r, true) }},
		{Method: http.MethodPost, Path: "manage/arr/routes/movie/standard/disable", Handle: func(r *api.Request) (api.Response, error) { return a.disableRoute(r, radarrTables) }},
		{Method: http.MethodPost, Path: "manage/arr/routes/series/standard/disable", Handle: func(r *api.Request) (api.Response, error) { return a.disableRoute(r, sonarrTables) }},
		{Method: http.MethodPost, Path: "manage/arr/submissions/:id/release", Handle: func(r *api.Request) (api.Response, error) { return a.release(r, radarrTables) }},
		{Method: http.MethodPost, Path: "manage/arr/series-submissions/:id/release", Handle: func(r *api.Request) (api.Response, error) { return a.release(r, sonarrTables) }},
		{Method: http.MethodPost, Path: "manage/arr/submissions//release", Handle: func(r *api.Request) (api.Response, error) { return a.release(r, radarrTables) }},
		{Method: http.MethodPost, Path: "manage/arr/series-submissions//release", Handle: func(r *api.Request) (api.Response, error) { return a.release(r, sonarrTables) }},
	}
	routes = append(routes, a.setupRoutes()...)
	routes = append(routes, api.Route{Method: "*", Path: "manage/arr/*", Handle: arrUnknownEndpoint})
	for i := range routes {
		routes[i].Group = ArrGroup
		routes[i].NotReady = "Radarr and Sonarr hand-off awaits independent review"
		handle := routes[i].Handle
		routes[i].Handle = func(r *api.Request) (api.Response, error) {
			response, err := handle(r)
			response.CacheControl = "private, no-store"
			return response, err
		}
	}
	return routes
}

func arrUnknownEndpoint(r *api.Request) (api.Response, error) {
	if err := arrAdminRate(r); err != nil {
		return api.Response{}, err
	}
	return api.Response{}, api.Fail(404, "Unknown endpoint.")
}

func arrAdminRate(r *api.Request) error {
	if r.HTTP.Method == http.MethodGet {
		return r.RateLimit("arr:read:"+r.Device, 240)
	}
	return r.RateLimit("arr:write:"+r.Device, 60)
}

type arrRouteView struct {
	Kind              any  `json:"kind"`
	Tier              any  `json:"tier"`
	TargetID          any  `json:"targetId"`
	TranslationDigest any  `json:"translationDigest"`
	EnabledAt         any  `json:"enabledAt"`
	Stale             bool `json:"stale"`
}

func (a *arrRoutes) routeView(s *api.Scope, t arrTables, route media.Row) (arrRouteView, error) {
	out := arrRouteView{route["kind"].JS(), route["tier"].JS(), route["target_id"].JS(), route["digest"].JS(), route["enabled_at"].JS(), true}
	observed, err := firstRow(s, "SELECT config_revision,fingerprint FROM "+t.targets+" WHERE id=?", out.TargetID)
	if err != nil || observed == nil || observed["fingerprint"].JS() != route["fingerprint"].JS() ||
		observed["config_revision"].JS() != route["config_revision"].JS() {
		return out, err
	}
	configured := slices.ContainsFunc(a.targets, func(target arrTarget) bool {
		return target.id == out.TargetID && target.revision == route["config_revision"].JS()
	})
	if !configured {
		return out, nil
	}
	translation, err := jsjson.Parse(scanText(route, "translation"))
	if err != nil {
		return out, api.ErrUnproven
	}
	mapping := arrValue(arrValue(translation, "root"), "mapping")
	if mapping != nil {
		_, mappings := a.scopeFacts()
		current := mappings.current(api.JSString(out.TargetID), arrText(mapping, "arrRoot"))
		if current == nil || current.Revision != arrText(mapping, "revision") {
			return out, nil
		}
	}
	out.Stale = false
	return out, nil
}

type arrStatusViews struct {
	Routes      []arrRouteView   `json:"routes"`
	Submissions []*jsjson.Object `json:"submissions"`
}

func (a *arrRoutes) statusViews(s *api.Scope, t arrTables) (arrStatusViews, error) {
	out := arrStatusViews{Routes: []arrRouteView{}, Submissions: []*jsjson.Object{}}
	row, err := t.route(s)
	if err != nil {
		return out, err
	}
	if row != nil {
		view, err := a.routeView(s, t, row)
		if err != nil {
			return out, err
		}
		out.Routes = append(out.Routes, view)
	}
	rows, err := scanAll(s, "SELECT * FROM "+t.submissions+" ORDER BY updated_at DESC,rowid DESC LIMIT 100")
	if err != nil {
		return out, err
	}
	for _, row := range rows {
		view, err := t.submissionView(s, row)
		if err != nil {
			return out, err
		}
		out.Submissions = append(out.Submissions, view)
	}
	return out, nil
}

func (a *arrRoutes) status(r *api.Request) (api.Response, error) {
	if err := arrAdminRate(r); err != nil {
		return api.Response{}, err
	}
	out := jsjson.NewObject()
	err := r.Read(func(s *api.Scope) error {
		if err := metadataAdministrator(s); err != nil {
			return err
		}
		targets := make([]*jsjson.Object, 0, len(a.targets))
		for _, t := range a.targets {
			target, err := arrTargetView(s, t)
			if err != nil {
				return err
			}
			targets = append(targets, target)
		}
		_, mappings := a.scopeFacts()
		movies, err := a.statusViews(s, radarrTables)
		if err != nil {
			return err
		}
		series, err := a.statusViews(s, sonarrTables)
		if err != nil {
			return err
		}
		out.Set("targets", targets)
		out.Set("problems", append(slices.Clone(a.problems), mappings.problems...))
		out.Set("routes", movies.Routes)
		out.Set("submissions", movies.Submissions)
		out.Set("series", series)
		return nil
	})
	return api.JSON(out), err
}

func arrTargetView(s *api.Scope, target arrTarget) (*jsjson.Object, error) {
	table := arrTableGroup(target.app == "sonarr").targets
	row, err := firstRow(s, "SELECT * FROM "+table+" WHERE id=?", target.id)
	if err != nil {
		return nil, err
	}
	var verified *jsjson.Object
	if row != nil {
		facts, err := jsjson.Parse(scanText(row, "facts"))
		if err != nil {
			return nil, api.ErrUnproven
		}
		verified = jsjson.NewObject()
		state := "stale"
		if scanText(row, "config_revision") == target.revision {
			state = "verified"
		}
		verified.Set("state", state)
		verified.Set("version", row["version"].JS())
		verified.Set("verifiedAt", row["verified_at"].JS())
		verified.Set("qualityProfiles", arrValue(facts, "qualityProfiles"))
		roots := []*jsjson.Object{}
		for _, root := range arrList(facts, "rootFolders") {
			view := jsjson.NewObject()
			view.Set("path", arrValue(root, "path"))
			view.Set("mapped", arrText(root, "libraryId") != "")
			view.Set("libraryId", arrValue(root, "libraryId"))
			if arrValue(root, "mapping") != nil {
				view.Set("pathMapped", true)
			}
			roots = append(roots, view)
		}
		verified.Set("rootFolders", roots)
		verified.Set("tags", arrValue(facts, "tags"))
		verified.Set("customFormats", arrValue(facts, "customFormats"))
	}
	out := jsjson.NewObject()
	out.Set("id", target.id)
	out.Set("app", target.app)
	out.Set("configured", true)
	out.Set("problem", nil)
	out.Set("verified", verified)
	return out, nil
}

func (a *arrRoutes) adminObservation(r *api.Request, targetID string, series bool) (arrObservation, error) {
	if err := r.Read(metadataAdministrator); err != nil {
		return arrObservation{}, err
	}
	target, err := configuredArrTarget(a.targets, a.problems, targetID)
	if err != nil {
		return arrObservation{}, err
	}
	if series && target.app != "sonarr" {
		return arrObservation{}, api.Fail(409, "Series are routed only to a Sonarr target.")
	}
	if !series && target.app != "radarr" {
		return arrObservation{}, api.Fail(409, "Films are routed only to a Radarr target.")
	}
	observation, err := a.observe(r.Context(), target)
	if err != nil {
		return observation, err
	}
	err = r.Write(func(w *api.Writing) error {
		if err := metadataAdministrator(&w.Scope); err != nil {
			return err
		}
		return saveArrObservation(w, observation)
	})
	return observation, err
}

func (a *arrRoutes) reviewRoute(r *api.Request, confirm bool) (api.Response, error) {
	if err := arrAdminRate(r); err != nil {
		return api.Response{}, err
	}
	raw, err := r.ReadJSON()
	if err != nil {
		return api.Response{}, err
	}
	body, series, err := arrReviewInput(raw, confirm)
	if err != nil {
		return api.Response{}, err
	}
	translation := arrValue(body, "translation").(*jsjson.Object)
	observation, err := a.adminObservation(r, arrText(translation, "targetId"), series)
	if err != nil {
		return api.Response{}, err
	}
	review, err := a.reviewTranslation(observation, translation)
	if err != nil {
		return api.Response{}, err
	}
	if !confirm {
		return api.JSON(struct {
			Review arrTranslationReview `json:"review"`
		}{review}), nil
	}
	tables := arrTableGroup(series)
	var check func(*api.Writing) error
	if given := arrText(body, "digest"); review.Digest != given {
		check, err = a.setupConfirmation(r, observation.target, given, review)
		if err != nil {
			return api.Response{}, err
		}
		if check == nil {
			return api.Response{}, api.Fail(409, fmt.Sprintf("%s or this route changed since it was reviewed. Review the route again.", tables.app))
		}
	}
	var current arrRouteView
	encoded, err := review.stored()
	if err != nil {
		return api.Response{}, err
	}
	err = r.Write(func(w *api.Writing) error {
		if err := metadataAdministrator(&w.Scope); err != nil {
			return err
		}
		if check != nil {
			if err := check(w); err != nil {
				return err
			}
		}
		if err := tables.refuseNativeWork(&w.Scope); err != nil {
			return err
		}
		return tables.enable(w, observation, review.Digest, encoded)
	})
	if err != nil {
		return api.Response{}, err
	}
	err = r.Read(func(s *api.Scope) error {
		row, err := tables.route(s)
		if err != nil {
			return err
		}
		current, err = a.routeView(s, tables, row)
		return err
	})
	return api.JSON(struct {
		Route arrRouteView `json:"route"`
	}{current}), err
}

func (t arrTables) refuseNativeWork(s *api.Scope) error {
	item, items := "film", "films"
	if t.series {
		item, items = "series", "series"
	}
	var jobs, upgrades int
	if err := s.QueryRow(`SELECT COUNT(*) FROM download_jobs j JOIN titles t ON t.id=j.title_id
		WHERE t.kind=? AND j.state NOT IN ('failed','imported')`, t.kind).Scan(&jobs); err != nil {
		return err
	}
	if jobs > 0 {
		plural, them := " is", "it"
		if jobs != 1 {
			plural, them = "s are", "them"
		}
		return api.Fail(409, fmt.Sprintf("%d %s download%s still tracked by Lantern’s own downloader. Let %s finish or fail before routing %s to %s.", jobs, item, plural, them, items, t.app))
	}
	exists, err := tableExists(s, "acquisition_upgrade_policies")
	if err != nil || !exists {
		return err
	}
	if err := s.QueryRow(`SELECT COUNT(*) FROM acquisition_upgrade_policies p JOIN titles t ON t.id=p.title_id
		WHERE t.kind=? AND p.state='active'`, t.kind).Scan(&upgrades); err != nil {
		return err
	}
	if upgrades > 0 {
		plural, them := "y is", "it"
		if upgrades != 1 {
			plural, them = "ies are", "them"
		}
		return api.Fail(409, fmt.Sprintf("%d %s upgrade polic%s active. Cancel %s before routing %s to %s.", upgrades, item, plural, them, items, t.app))
	}
	return nil
}

func (t arrTables) enable(w *api.Writing, observation arrObservation, digest, translation string) error {
	now := w.Now()
	args := []any{t.kind, observation.target.id, observation.target.revision, observation.fingerprint, translation, digest, w.Profile.ID, now}
	columns, values, replacements := "", "", ""
	if !t.series {
		columns, values, replacements = ",upgrade_acknowledged", ",0", ",upgrade_acknowledged=0"
	}
	_, err := w.Exec("INSERT INTO "+t.routes+" (kind,tier,target_id,config_revision,fingerprint,translation,digest,enabled_by,enabled_at"+columns+
		") VALUES (?,'standard',?,?,?,?,?,?,?"+values+") ON CONFLICT(kind,tier) DO UPDATE SET target_id=excluded.target_id,"+
		"config_revision=excluded.config_revision,fingerprint=excluded.fingerprint,translation=excluded.translation,"+
		"digest=excluded.digest,enabled_by=excluded.enabled_by,enabled_at=excluded.enabled_at"+replacements, args...)
	if err != nil {
		return err
	}
	return t.addRouteEvent(w, "enabled", observation.target.id, digest, now)
}

func (t arrTables) addRouteEvent(w *api.Writing, action, target, digest string, now int64) error {
	if t.series {
		_, err := w.Exec("INSERT INTO "+t.routeEvents+" (id,action,target_id,digest,actor_id,at) VALUES (?,?,?,?,?,?)",
			newID(), action, target, digest, w.Profile.ID, now)
		return err
	}
	_, err := w.Exec("INSERT INTO "+t.routeEvents+" (id,kind,tier,action,target_id,digest,actor_id,at) VALUES (?,'movie','standard',?,?,?,?,?)",
		newID(), action, target, digest, w.Profile.ID, now)
	return err
}

func (a *arrRoutes) disableRoute(r *api.Request, tables arrTables) (api.Response, error) {
	if err := arrAdminRate(r); err != nil {
		return api.Response{}, err
	}
	raw, err := r.ReadJSON()
	if err != nil {
		return api.Response{}, err
	}
	if _, ok := arrStrict()(raw); !ok {
		return api.Response{}, api.Fail(400, "This request is not valid.")
	}
	disabled := false
	err = r.Write(func(w *api.Writing) error {
		if err := metadataAdministrator(&w.Scope); err != nil {
			return err
		}
		route, err := tables.route(&w.Scope)
		if err != nil || route == nil {
			return err
		}
		if _, err := w.Exec("DELETE FROM "+tables.routes+" WHERE kind=? AND tier='standard'", tables.kind); err != nil {
			return err
		}
		disabled = true
		return tables.addRouteEvent(w, "disabled", scanText(route, "target_id"), scanText(route, "digest"), w.Now())
	})
	return api.JSON(struct {
		Disabled bool `json:"disabled"`
	}{disabled}), err
}

func (a *arrRoutes) release(r *api.Request, tables arrTables) (api.Response, error) {
	if err := arrAdminRate(r); err != nil {
		return api.Response{}, err
	}
	raw, err := r.ReadJSON()
	if err != nil {
		return api.Response{}, err
	}
	body, ok := arrStrict(arrField("acknowledge", arrAcknowledge), arrField("updatedAt", arrNonnegative))(raw)
	if !ok {
		return api.Response{}, api.Fail(400, "This request is not valid.")
	}
	id := r.Param("id")
	missing := api.Fail(404, fmt.Sprintf("This %s submission is not available.", tables.app))
	updatedAt := arrNumber(body, "updatedAt")
	released := false
	err = r.Write(func(w *api.Writing) error {
		if err := metadataAdministrator(&w.Scope); err != nil {
			return err
		}
		if _, ok := arrDigestInput(id); !ok {
			return missing
		}
		row, err := firstRow(&w.Scope, "SELECT * FROM "+tables.submissions+" WHERE id=?", id)
		if err != nil {
			return err
		}
		if row == nil {
			return missing
		}
		if row["resolved_at"].Truthy() {
			return nil
		}
		if row["updated_at"].JS() != updatedAt {
			return api.Fail(409, fmt.Sprintf("This %s submission changed. Refresh and review it again.", tables.app))
		}
		now := w.Now()
		state, item := "submitting", "film"
		busy := "Lantern is adding this film to Radarr right now. Try again shortly."
		if tables.series {
			state, item = "sending", "series"
			busy = "Lantern is sending this series’ change to Sonarr right now. Try again shortly."
		}
		if scanText(row, "state") == state && api.Number(row["claim_until"].JS()) > float64(now) {
			return api.Fail(409, busy)
		}
		if _, err := w.Exec("UPDATE "+tables.submissions+" SET resolved_at=?,resolved_by=?,resolution='released',claim_owner=NULL,claim_until=0,updated_at=? WHERE id=?",
			now, w.Profile.ID, now, id); err != nil {
			return err
		}
		details := jsjson.NewObject()
		details.Set("previousState", row["state"].JS())
		if tables.series {
			details.Set("phase", row["phase"].JS())
		}
		released = true
		return tables.addEvent(w, id, "released", fmt.Sprintf("An administrator released this %s from %s routing. %s and its files were not changed.", item, tables.app, tables.app), details)
	})
	if err != nil {
		return api.Response{}, err
	}
	var submission *jsjson.Object
	err = r.Read(func(s *api.Scope) error {
		row, err := firstRow(s, "SELECT * FROM "+tables.submissions+" WHERE id=?", id)
		if err != nil {
			return err
		}
		submission, err = tables.submissionView(s, row)
		return err
	})
	return api.JSON(struct {
		Released   bool           `json:"released"`
		Submission *jsjson.Object `json:"submission"`
	}{released, submission}), err
}
