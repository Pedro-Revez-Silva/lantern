package routes

import (
	"strconv"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

type arrOwnership struct {
	tables            arrTables
	route, submission media.Row
}

func (t arrTables) ownership(s *api.Scope, titleID, titleKind any) (arrOwnership, error) {
	out := arrOwnership{tables: t}
	ready, err := tableExists(s, t.submissions)
	if err != nil || !ready {
		return out, err
	}
	out.submission, err = t.openSubmission(s, titleID)
	if err != nil || titleKind != t.kind {
		return out, err
	}
	out.route, err = t.route(s)
	return out, err
}

func (o arrOwnership) active() bool { return o.route != nil || o.submission != nil }

func findArrOwnership(s *api.Scope, titleID string) (arrOwnership, error) {
	var kind string
	row, err := firstRow(s, "SELECT kind FROM titles WHERE id=?", titleID)
	if err != nil {
		return arrOwnership{}, err
	}
	kind = scanText(row, "kind")
	radarr, err := radarrTables.ownership(s, titleID, kind)
	if err != nil || radarr.active() {
		return radarr, err
	}
	return sonarrTables.ownership(s, titleID, kind)
}

func (a *arrRoutes) RouteFor(s *api.Scope, id string) (bool, error) {
	ownership, err := findArrOwnership(s, id)
	return ownership.active(), err
}

func (a *arrRoutes) NativeScope(s *api.Scope, id string) error {
	return nativeArrScope(s, id)
}

func nativeArrScope(s *api.Scope, id string) error {
	ownership, err := findArrOwnership(s, id)
	if err != nil || !ownership.active() {
		return err
	}
	if ownership.tables.series {
		return api.Fail(409, "Sonarr manages acquisition for this series. Lantern’s own downloader and upgrades are not used for it.")
	}
	return api.Fail(409, "Radarr manages acquisition for this film. Lantern’s own downloader and upgrades are not used for it.")
}

func (a *arrRoutes) Signature(s *api.Scope, id string) (string, error) {
	ownership, err := findArrOwnership(s, id)
	if err != nil || !ownership.active() {
		return "", err
	}
	namespace := "arr"
	if ownership.tables.series {
		namespace = "arr-series"
	}
	var released int
	err = s.QueryRow("SELECT COUNT(*) FROM "+ownership.tables.submissions+" WHERE title_id=? AND resolved_at IS NOT NULL", id).Scan(&released)
	if err != nil {
		return "", err
	}
	proof := ""
	if scanText(ownership.submission, "state") == "available" {
		current, err := ownership.tables.proofCurrent(s, ownership.submission)
		if err != nil {
			return "", err
		}
		proof = strconv.FormatBool(current)
	}
	return arrHash([]any{namespace, scanText(ownership.route, "digest"), released, proof}), nil
}

func (t arrTables) titleStatus(s *api.Scope, titleID, titleKind string) (*jsjson.Object, error) {
	ready, err := tableExists(s, t.submissions)
	if err != nil || !ready {
		return nil, err
	}
	ownership, err := t.ownership(s, titleID, titleKind)
	if err != nil {
		return nil, err
	}
	if ownership.submission == nil {
		ownership.submission, err = firstRow(s, "SELECT * FROM "+t.submissions+" WHERE title_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1", titleID)
		if err != nil {
			return nil, err
		}
	}
	if !ownership.active() {
		return nil, nil
	}
	var route, submission *jsjson.Object
	if ownership.route != nil {
		route = jsjson.NewObject()
		route.Set("kind", t.kind)
		route.Set("tier", "standard")
		route.Set("targetId", ownership.route["target_id"].JS())
	}
	if ownership.submission != nil {
		submission, err = t.submissionView(s, ownership.submission)
		if err != nil {
			return nil, err
		}
	}
	out := jsjson.NewObject()
	out.Set("route", route)
	out.Set("submission", submission)
	return out, nil
}

func (a *arrRoutes) TitleStatus(s *api.Scope, id string) (any, error) {
	return arrTitleStatus(s, id)
}

func arrTitleStatus(s *api.Scope, id string) (any, error) {
	title, err := firstRow(s, "SELECT kind FROM titles WHERE id=?", id)
	if err != nil {
		return nil, err
	}
	kind := scanText(title, "kind")
	series, err := sonarrTables.titleStatus(s, id, kind)
	if err != nil {
		return nil, err
	}
	if series != nil {
		out := jsjson.NewObject()
		out.Set("route", nil)
		out.Set("submission", nil)
		out.Set("series", series)
		return out, nil
	}
	movie, err := radarrTables.titleStatus(s, id, kind)
	if err != nil || movie == nil {
		return nil, err
	}
	return movie, nil
}

type arrStage struct {
	name, message string
	progress      any
	unfulfilled   bool
}

func readArrStage(s *api.Scope, titleID any) (*arrStage, error) {
	for _, tables := range []arrTables{sonarrTables, radarrTables} {
		exists, err := tableExists(s, tables.submissions)
		if err != nil {
			return nil, err
		}
		if !exists {
			continue
		}
		row, err := tables.openSubmission(s, titleID)
		if err != nil {
			return nil, err
		}
		if row != nil {
			return tables.requestStage(s, row)
		}
	}
	return nil, nil
}

func (t arrTables) requestStage(s *api.Scope, row media.Row) (*arrStage, error) {
	current, err := t.proofCurrent(s, row)
	if err != nil {
		return nil, err
	}
	stage := &arrStage{message: scanText(row, "message"), unfulfilled: !current}
	if current {
		return stage, nil
	}
	stage.name = "validating"
	switch scanText(row, "state") {
	case "planned", "submitting", "sending", "added", "adopted", "searching", "mapping", "tracking":
		stage.name = "searching"
	case "unknown", "failed", "mismatch", "conflict", "removed", "nonconforming":
		stage.name = "failed"
	case "downloading":
		stage.name = "downloading"
		stage.progress = arrPercent(row)
	case "available":
		stage.message = "The film’s file or its acquisition policy changed since Lantern checked it. Lantern will check it again before counting the request as fulfilled."
		if t.series {
			stage.message = "A requested episode, its file or this series’ acquisition policy changed since Lantern checked it. Lantern will check again before counting the request as fulfilled."
		}
	}
	return stage, nil
}
