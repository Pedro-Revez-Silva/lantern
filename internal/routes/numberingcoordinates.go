package routes

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/nodepath"
	"lantern/internal/store"
)

const (
	numberingReviewUnavailable = "This review is unavailable. Review the mapping again."
	numberingReviewLifetime    = int64(10 * time.Minute / time.Millisecond)
	numberingReplayLifetime    = int64(24 * time.Hour / time.Millisecond)
)

var (
	numberingReviewID  = regexp.MustCompile(`^[a-f0-9]{32}$`)
	numberingDigest    = regexp.MustCompile(`^[a-f0-9]{64}$`)
	absoluteCoordinate = regexp.MustCompile(`^[0-9]{1,4}$`)
	dateCoordinate     = regexp.MustCompile(`^(19|20)[0-9]{2}-[0-9]{2}-[0-9]{2}$`)
	coordinateRoute    = regexp.MustCompile(`^series/([^/]+)/matching/coordinates/previews(?:/([^/]+)/confirm)?$`)
	coordinateFamily   = rateFamily{Bucket: "source-coordinates:", Limit: 20, Group: numberingGroup, Members: []familyMember{
		{Node: "http.ts: if (/^series\\/[^/]+\\/matching\\/coordinates(?:\\/|$)/.test(path)) {", Routes: []string{"* series/:title/matching/coordinates/*"}},
	}}
)

type sourceCoordinate struct {
	Kind  any `json:"kind"`
	Value any `json:"value"`
}

func coordinateFrom(row media.Row) sourceCoordinate {
	return sourceCoordinate{row["scheme"].JS(), row["coordinate"].JS()}
}

func (c sourceCoordinate) label() string {
	if c.Kind == "absolute" {
		return "Absolute episode " + api.JSString(c.Value)
	}
	return "Air date " + api.JSString(c.Value)
}

func parseCoordinate(kind, value string) (sourceCoordinate, error) {
	if kind == "absolute" {
		if absoluteCoordinate.MatchString(value) {
			n, _ := strconv.Atoi(value)
			return sourceCoordinate{kind, strconv.Itoa(n)}, nil
		}
		return sourceCoordinate{}, api.Fail(400, "Enter an absolute episode number from 0 to 9999.")
	}
	if dateCoordinate.MatchString(value) {
		if _, err := time.Parse(time.DateOnly, value); err == nil {
			return sourceCoordinate{kind, value}, nil
		}
	}
	return sourceCoordinate{}, api.Fail(400, "Enter a real calendar date as YYYY-MM-DD.")
}

type coordinateEpisode struct {
	ID     any `json:"id"`
	Season any `json:"season"`
	Number any `json:"number"`
	Name   any `json:"name"`
}

type coordinateState struct {
	State   any                                 `json:"state"`
	Episode jsjson.Optional[*coordinateEpisode] `json:"episode"`
}

type coordinateHistoryEntry struct {
	ID         any              `json:"id"`
	At         any              `json:"at"`
	Actor      any              `json:"actorName"`
	SourceID   any              `json:"sourceId"`
	Coordinate sourceCoordinate `json:"coordinate"`
	From       coordinateState  `json:"from"`
	To         coordinateState  `json:"to"`
	Evidence   any              `json:"evidence"`
}

func numberingEpisode(s *api.Scope, titleID string, episodeID any) (*coordinateEpisode, error) {
	if !numberingTruthy(episodeID) {
		return nil, nil
	}
	row, err := firstRow(s, "SELECT id,season,number,name FROM episodes WHERE id=? AND title_id=?", episodeID, titleID)
	if err != nil || row == nil {
		return nil, err
	}
	return &coordinateEpisode{row["id"].JS(), row["season"].JS(), row["number"].JS(), row["name"].JS()}, nil
}

func numberingState(s *api.Scope, titleID string, state, episodeID any) (coordinateState, error) {
	switch {
	case state == "none":
		return coordinateState{State: "none"}, nil
	case state == "blocked" || !numberingTruthy(episodeID):
		return coordinateState{State: "blocked"}, nil
	}
	episode, err := numberingEpisode(s, titleID, episodeID)
	if err != nil {
		return coordinateState{}, err
	}
	if episode == nil {
		episode = &coordinateEpisode{episodeID, 0, 0, ""}
	}
	return coordinateState{State: "mapped", Episode: jsjson.Some(episode)}, nil
}

func coordinateHistory(s *api.Scope, titleID string) ([]coordinateHistoryEntry, error) {
	rows, err := scanAll(s, `SELECT c.*,p.name actor_name FROM episode_coordinate_changes c LEFT JOIN profiles p ON p.id=c.actor_id
		WHERE c.title_id=? ORDER BY c.at DESC, c.rowid DESC LIMIT 30`, titleID)
	if err != nil {
		return nil, err
	}
	entries := make([]coordinateHistoryEntry, 0, len(rows))
	for _, row := range rows {
		from, to, err := coordinateChangeStates(s, titleID, row)
		if err != nil {
			return nil, err
		}
		entries = append(entries, coordinateHistoryEntry{row["id"].JS(), row["at"].JS(), row["actor_name"].JS(), row["source_id"].JS(), coordinateFrom(row), from, to, row["evidence"].JS()})
	}
	return entries, nil
}

func coordinateChangeStates(s *api.Scope, titleID string, row media.Row) (coordinateState, coordinateState, error) {
	from, err := numberingState(s, titleID, row["from_state"].JS(), row["from_episode_id"].JS())
	if err != nil {
		return coordinateState{}, coordinateState{}, err
	}
	to, err := numberingState(s, titleID, row["to_state"].JS(), row["to_episode_id"].JS())
	return from, to, err
}

func currentCoordinate(s *api.Scope, sourceID any, coordinate sourceCoordinate) (media.Row, error) {
	return firstRow(s, "SELECT * FROM episode_coordinate_aliases WHERE source_id=? AND scheme=? AND coordinate=?", sourceID, coordinate.Kind, coordinate.Value)
}

func numberingEqual(a, b any) bool {
	switch a := a.(type) {
	case nil:
		return b == nil
	case string:
		value, ok := b.(string)
		return ok && a == value
	case float64:
		value, ok := b.(float64)
		return ok && a == value
	default:
		return false
	}
}

func numberingTruthy(value any) bool {
	return value != nil && value != "" && value != float64(0)
}

func coordinateMapping(row media.Row) string {
	switch {
	case row == nil:
		return "none"
	case row["episode_id"].Truthy():
		return "mapped"
	default:
		return "blocked"
	}
}

func coordinateConflict(s *api.Scope, sourceID, episodeID any, coordinate sourceCoordinate) error {
	const suffix = " of this source already maps to this episode. Combined or split episodes need segment review."
	other, err := firstRow(s, "SELECT scheme,coordinate FROM episode_coordinate_aliases WHERE source_id=? AND episode_id=? AND NOT (scheme=? AND coordinate=?)",
		sourceID, episodeID, coordinate.Kind, coordinate.Value)
	if err != nil {
		return err
	}
	if other != nil {
		return api.Fail(409, coordinateFrom(other).label()+suffix)
	}
	other, err = firstRow(s, "SELECT season,number FROM episode_aliases WHERE source_id=? AND episode_id=?", sourceID, episodeID)
	if err != nil {
		return err
	}
	if other != nil {
		return api.Fail(409, "Source S"+api.JSString(other["season"].JS())+" E"+api.JSString(other["number"].JS())+suffix)
	}
	return nil
}

var coordinateNamespace = regexp.MustCompile(`^series/[^/]+/matching/coordinates(?:/|$)`)

func coordinatePreflight(r *http.Request) bool {
	if r.Method != http.MethodOptions {
		return false
	}
	pathname := nodepath.Pathname(r)
	path, apiPath := nodepath.APIPath(pathname)
	return apiPath && nodepath.Decodable(pathname) && coordinateNamespace.MatchString(path)
}

func serveCoordinatePreflight(r *api.Request) (http.Handler, bool) {
	return api.ReservedRouteProtocol(r.HTTP.Method, true), true
}

func reviewNumberingCoordinate(r *api.Request) (api.Response, error) {
	if err := coordinateFamily.hit(r, r.Device); err != nil {
		return api.Response{}, err
	}
	if err := r.Read(func(s *api.Scope) error { return s.RequireAcquisitionAdministrator() }); err != nil {
		return api.Response{}, err
	}
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	match := coordinateRoute.FindStringSubmatch(path)
	if match == nil || r.HTTP.Method != http.MethodPost || len(jsstring.Units(match[1])) > 100 || len(jsstring.Units(match[2])) > 100 {
		return api.Response{}, api.Fail(404, "Unknown numbering endpoint.")
	}
	if match[2] != "" && !numberingReviewID.MatchString(match[2]) {
		return api.Response{}, api.Fail(404, numberingReviewUnavailable)
	}
	raw, err := r.ReadJSON()
	if err != nil {
		return api.Response{}, err
	}
	if match[2] != "" {
		return confirmNumberingCoordinate(r, match[2], raw)
	}
	return previewNumberingCoordinate(r, raw)
}

type coordinateSource struct {
	ID       any `json:"id"`
	Name     any `json:"name"`
	Kind     any `json:"kind"`
	Indexer  any `json:"indexerId"`
	Group    any `json:"group"`
	Mode     any `json:"mode"`
	Revision any `json:"revision"`
}

type coordinateEffects struct {
	FutureOnly          bool `json:"futureOnly"`
	FilesWithCoordinate any  `json:"filesWithThisCoordinate"`
	TargetFiles         any  `json:"targetFiles"`
	PendingDownloads    any  `json:"pendingDownloads"`
	MatchingPaused      bool `json:"matchingPaused"`
}

type coordinatePreview struct {
	ID         string            `json:"id"`
	Digest     string            `json:"digest"`
	CreatedAt  int64             `json:"createdAt"`
	ExpiresAt  int64             `json:"expiresAt"`
	TitleID    string            `json:"titleId"`
	TitleName  any               `json:"titleName"`
	Source     coordinateSource  `json:"source"`
	Coordinate sourceCoordinate  `json:"coordinate"`
	Current    coordinateState   `json:"current"`
	Proposed   coordinateState   `json:"proposed"`
	Evidence   any               `json:"evidence"`
	Effects    coordinateEffects `json:"effects"`
}

func previewNumberingCoordinate(r *api.Request, raw any) (api.Response, error) {
	key := api.Text(api.Length(1, 100))
	input, err := api.StrictShape(raw, api.Field{Name: "sourceId", Check: key},
		api.Field{Name: "sourceRevision", Check: api.Text(api.Matches(numberingReviewID))},
		api.Field{Name: "kind", Check: api.OneOf("absolute", "date")},
		api.Field{Name: "value", Check: api.Text(api.Trim, api.Length(1, 10))},
		api.Field{Name: "episodeId", Check: api.Nullable(key)}, numberingEvidence)
	if err != nil {
		return api.Response{}, err
	}
	var preview coordinatePreview
	err = r.Write(func(w *api.Writing) error {
		if err := w.RequireAcquisitionAdministrator(); err != nil {
			return err
		}
		title, err := numberingTitle(&w.Scope, r.Param("title"))
		if err != nil {
			return err
		}
		coordinate, err := parseCoordinate(numberingValue(input, "kind").(string), numberingValue(input, "value").(string))
		if err != nil {
			return err
		}
		preview, err = storeCoordinatePreview(w, title, input, coordinate, r.Now())
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	err = r.Read(func(s *api.Scope) error {
		if err := s.RequireAcquisitionAdministrator(); err != nil {
			return err
		}
		if _, err := numberingTitle(s, preview.TitleID); err != nil {
			return err
		}
		effects, err := coordinatePreviewEffects(s, preview.TitleID, preview.Source.ID, preview.Coordinate,
			numberingValue(input, "episodeId"), preview.Source.Mode == "review")
		preview.Effects = effects
		return err
	})
	return api.Response{Status: http.StatusCreated, Body: preview}, err
}

func storeCoordinatePreview(w *api.Writing, title api.Title, input *jsjson.Object, coordinate sourceCoordinate, now int64) (coordinatePreview, error) {
	sourceID := numberingValue(input, "sourceId")
	source, err := firstRow(w, "SELECT * FROM series_sources WHERE id=? AND title_id=?", sourceID, title.ID)
	if err != nil {
		return coordinatePreview{}, err
	}
	if source == nil {
		return coordinatePreview{}, api.Fail(404, numberingSourceMissing)
	}
	revision := source["revision"].JS()
	if revision != numberingValue(input, "sourceRevision") {
		return coordinatePreview{}, api.Fail(409, "This source’s numbering changed. Review the current mappings again.")
	}
	episodeID := numberingValue(input, "episodeId")
	target, err := numberingEpisode(&w.Scope, title.ID, episodeID)
	if err != nil {
		return coordinatePreview{}, err
	}
	if episodeID != nil && target == nil {
		return coordinatePreview{}, api.Fail(400, numberingEpisodeMissing)
	}
	alias, err := currentCoordinate(&w.Scope, sourceID, coordinate)
	if err != nil {
		return coordinatePreview{}, err
	}
	fromState, fromID := coordinateMapping(alias), alias["episode_id"].JS()
	if alias != nil && fromID == episodeID {
		return coordinatePreview{}, api.Fail(400, "This source coordinate already has that mapping.")
	}
	var season, number any
	proposed := coordinateState{State: "blocked"}
	if target != nil {
		if err := coordinateConflict(&w.Scope, sourceID, target.ID, coordinate); err != nil {
			return coordinatePreview{}, err
		}
		season, number = target.Season, target.Number
		proposed = coordinateState{State: "mapped", Episode: jsjson.Some(target)}
	}
	id, expiresAt := newID(), now+numberingReviewLifetime
	evidence := numberingValue(input, "evidence")
	serialized, err := jsjson.Marshal([]any{"source-coordinate-v1", id, w.Profile.ID, w.Profile.AccountID, title.ID,
		sourceID, revision, coordinate.Kind, coordinate.Value, fromState, fromID, episodeID, season, number, evidence, expiresAt})
	if err != nil {
		return coordinatePreview{}, err
	}
	sum := sha256.Sum256(serialized)
	digest := hex.EncodeToString(sum[:])
	current, err := numberingState(&w.Scope, title.ID, fromState, fromID)
	if err != nil {
		return coordinatePreview{}, err
	}
	if err := pruneCoordinatePreviews(w, now); err != nil {
		return coordinatePreview{}, err
	}
	_, err = w.Exec(`INSERT INTO episode_coordinate_previews (id,digest,profile_id,account_id,title_id,source_id,source_revision,scheme,coordinate,
		from_state,from_episode_id,to_episode_id,to_season,to_number,evidence,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		id, digest, w.Profile.ID, w.Profile.AccountID, title.ID, sourceID, revision, coordinate.Kind, coordinate.Value, fromState,
		fromID, episodeID, season, number, evidence, now, expiresAt)
	if err != nil {
		return coordinatePreview{}, err
	}
	summary := coordinateSource{sourceID, source["name"].JS(), source["kind"].JS(), source["indexer_id"].JS(), source["release_group"].JS(), source["mode"].JS(), revision}
	return coordinatePreview{
		ID: id, Digest: digest, CreatedAt: now, ExpiresAt: expiresAt, TitleID: title.ID,
		TitleName: title.Name.JS(), Source: summary, Coordinate: coordinate, Current: current,
		Proposed: proposed, Evidence: evidence,
	}, nil
}

func coordinatePreviewEffects(s *api.Scope, titleID string, sourceID any, coordinate sourceCoordinate, episodeID any, paused bool) (coordinateEffects, error) {
	var files, targets, pending store.Value
	err := s.QueryRow(`SELECT
		(SELECT COUNT(*) FROM file_episode_coordinates WHERE source_id=? AND scheme=? AND coordinate=?),
		(SELECT COUNT(*) FROM files WHERE episode_id=? AND present=1),
		(SELECT COUNT(*) FROM download_jobs WHERE title_id=? AND state IN ('submitting','unknown','downloading','validating'))`,
		sourceID, coordinate.Kind, coordinate.Value, episodeID, titleID).Scan(&files, &targets, &pending)
	return coordinateEffects{true, files.JS(), targets.JS(), pending.JS(), paused}, err
}

func pruneCoordinatePreviews(w *api.Writing, now int64) error {
	for _, statement := range []struct {
		sql  string
		args []any
	}{
		{"DELETE FROM episode_coordinate_previews WHERE expires_at<? AND (confirmed_at IS NULL OR confirmed_at<?)", []any{now, now - numberingReplayLifetime}},
		{"DELETE FROM episode_coordinate_previews WHERE profile_id=? AND confirmed_at IS NULL", []any{w.Profile.ID}},
		{"DELETE FROM episode_coordinate_previews WHERE confirmed_at IS NULL AND id NOT IN (SELECT id FROM episode_coordinate_previews WHERE confirmed_at IS NULL ORDER BY created_at DESC LIMIT 49)", nil},
	} {
		if _, err := w.Exec(statement.sql, statement.args...); err != nil {
			return err
		}
	}
	return nil
}

type coordinateReceipt struct {
	ChangeID   any                      `json:"changeId"`
	Replayed   bool                     `json:"replayed"`
	At         any                      `json:"at"`
	TitleID    string                   `json:"titleId"`
	SourceID   any                      `json:"sourceId"`
	Coordinate sourceCoordinate         `json:"coordinate"`
	From       coordinateState          `json:"from"`
	To         coordinateState          `json:"to"`
	Revision   any                      `json:"revision"`
	Current    coordinateReceiptCurrent `json:"current"`
}

type coordinateReceiptCurrent struct {
	State      coordinateState `json:"state"`
	Revision   any             `json:"revision"`
	Superseded bool            `json:"superseded"`
}

func confirmNumberingCoordinate(r *api.Request, previewID string, raw any) (api.Response, error) {
	input, err := api.StrictShape(raw, api.Field{Name: "digest", Check: api.Text(api.Matches(numberingDigest))},
		api.Field{Name: "acknowledge", Check: func(value any) (any, bool) { return value, value == true }})
	if err != nil {
		return api.Response{}, err
	}
	titleID := r.Param("title")
	var changeID any
	var replay bool
	err = r.Write(func(w *api.Writing) error {
		if err := w.RequireAcquisitionAdministrator(); err != nil {
			return err
		}
		row, err := firstRow(w, "SELECT * FROM episode_coordinate_previews WHERE id=? AND profile_id=? AND account_id=? AND title_id=?",
			previewID, w.Profile.ID, w.Profile.AccountID, titleID)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(404, numberingReviewUnavailable)
		}
		if row["digest"].JS() != numberingValue(input, "digest") {
			return api.Fail(409, "This review does not match. Review the mapping again.")
		}
		if _, err := numberingTitle(&w.Scope, titleID); err != nil {
			return err
		}
		if !row["confirmed_at"].IsNull() {
			changeID, replay = row["change_id"].JS(), true
			return nil
		}
		changeID, err = commitCoordinate(w, titleID, row, r.Now())
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	var receipt coordinateReceipt
	err = r.Read(func(s *api.Scope) error {
		if err := s.RequireAcquisitionAdministrator(); err != nil {
			return err
		}
		if _, err := numberingTitle(s, titleID); err != nil {
			return err
		}
		var err error
		receipt, err = coordinateChangeReceipt(s, titleID, changeID, replay)
		return err
	})
	return api.JSON(receipt), err
}

func commitCoordinate(w *api.Writing, titleID string, row media.Row, now int64) (string, error) {
	if api.Number(row["expires_at"].JS()) <= float64(now) {
		return "", api.Fail(409, "This review expired. Review the mapping again.")
	}
	sourceID, base := row["source_id"].JS(), row["source_revision"].JS()
	source, err := firstRow(w, "SELECT revision FROM series_sources WHERE id=? AND title_id=?", sourceID, titleID)
	if err != nil {
		return "", err
	}
	if source == nil {
		return "", api.Fail(409, "This series source changed since this review. Review it again.")
	}
	const stale = "This source’s numbering changed since this review. Review it again."
	if !numberingEqual(source["revision"].JS(), base) {
		return "", api.Fail(409, stale)
	}
	coordinate := coordinateFrom(row)
	alias, err := currentCoordinate(&w.Scope, sourceID, coordinate)
	if err != nil {
		return "", err
	}
	fromState, fromID := row["from_state"].JS(), row["from_episode_id"].JS()
	if coordinateMapping(alias) != fromState || !numberingEqual(alias["episode_id"].JS(), fromID) {
		return "", api.Fail(409, "This mapping changed since this review. Review it again.")
	}
	toID, toState := row["to_episode_id"].JS(), "blocked"
	if row["to_episode_id"].Truthy() {
		target, err := numberingEpisode(&w.Scope, titleID, toID)
		if err != nil {
			return "", err
		}
		if target == nil || !numberingEqual(target.Season, row["to_season"].JS()) || !numberingEqual(target.Number, row["to_number"].JS()) {
			return "", api.Fail(409, "The chosen episode changed since this review. Review it again.")
		}
		if err := coordinateConflict(&w.Scope, sourceID, toID, coordinate); err != nil {
			return "", err
		}
		toState = "mapped"
	}
	changeID, revision := newID(), newID()
	evidence := row["evidence"].JS()
	if _, err := w.Exec(`INSERT INTO episode_coordinate_aliases (source_id,scheme,coordinate,episode_id,evidence,change_id,actor_id,updated_at) VALUES (?,?,?,?,?,?,?,?)
		ON CONFLICT(source_id,scheme,coordinate) DO UPDATE SET episode_id=excluded.episode_id,evidence=excluded.evidence,
		change_id=excluded.change_id,actor_id=excluded.actor_id,updated_at=excluded.updated_at`,
		sourceID, coordinate.Kind, coordinate.Value, toID, evidence, changeID, w.Profile.ID, now); err != nil {
		return "", err
	}
	rotated, err := w.Exec("UPDATE series_sources SET revision=?,actor_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND revision=?", revision, w.Profile.ID, sourceID, base)
	if err != nil {
		return "", err
	}
	rows, err := rotated.RowsAffected()
	if err != nil {
		return "", err
	}
	if rows != 1 {
		return "", api.Fail(409, stale)
	}
	if _, err := w.Exec(`INSERT INTO episode_coordinate_changes (id,title_id,source_id,scheme,coordinate,from_state,from_episode_id,to_state,to_episode_id,
		base_revision,revision,actor_id,actor_account_id,preview_id,evidence,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		changeID, titleID, sourceID, coordinate.Kind, coordinate.Value, fromState, fromID, toState, toID, base,
		revision, w.Profile.ID, w.Profile.AccountID, row["id"].JS(), evidence, now); err != nil {
		return "", err
	}
	if err := recordCoordinateChange(w, titleID, sourceID, coordinate, alias, toID, evidence, changeID, revision); err != nil {
		return "", err
	}
	_, err = w.Exec("UPDATE episode_coordinate_previews SET confirmed_at=?,change_id=? WHERE id=?", now, changeID, row["id"].JS())
	return changeID, err
}

func recordCoordinateChange(w *api.Writing, titleID string, sourceID any, coordinate sourceCoordinate, previous media.Row, toID, evidence any, changeID, revision string) error {
	type mapping struct {
		Kind      any `json:"kind"`
		Value     any `json:"value"`
		EpisodeID any `json:"episodeId"`
	}
	var from *mapping
	if previous != nil {
		from = &mapping{coordinate.Kind, coordinate.Value, previous["episode_id"].JS()}
	}
	details, err := jsjson.Marshal(struct {
		Previous *mapping `json:"previous"`
		Current  struct {
			mapping
			Evidence any `json:"evidence"`
		} `json:"current"`
		ChangeID string `json:"changeId"`
		Revision string `json:"revision"`
	}{Previous: from, Current: struct {
		mapping
		Evidence any `json:"evidence"`
	}{mapping{coordinate.Kind, coordinate.Value, toID}, evidence}, ChangeID: changeID, Revision: revision})
	if err != nil {
		return err
	}
	_, err = w.Exec("INSERT INTO series_matching_audit (id,title_id,source_id,actor_id,action,details) VALUES (?,?,?,?,?,?)",
		newID(), titleID, sourceID, w.Profile.ID, "coordinate-alias", string(details))
	return err
}

func coordinateChangeReceipt(s *api.Scope, titleID string, changeID any, replay bool) (coordinateReceipt, error) {
	row, err := firstRow(s, "SELECT * FROM episode_coordinate_changes WHERE id=?", changeID)
	if err != nil {
		return coordinateReceipt{}, err
	}
	if row == nil {
		return coordinateReceipt{}, errors.New("confirmed coordinate review has no change")
	}
	coordinate, sourceID := coordinateFrom(row), row["source_id"].JS()
	alias, err := currentCoordinate(s, sourceID, coordinate)
	if err != nil {
		return coordinateReceipt{}, err
	}
	source, err := firstRow(s, "SELECT revision FROM series_sources WHERE id=?", sourceID)
	if err != nil {
		return coordinateReceipt{}, err
	}
	from, to, err := coordinateChangeStates(s, titleID, row)
	if err != nil {
		return coordinateReceipt{}, err
	}
	current, err := numberingState(s, titleID, coordinateMapping(alias), alias["episode_id"].JS())
	if err != nil {
		return coordinateReceipt{}, err
	}
	return coordinateReceipt{changeID, replay, row["at"].JS(), titleID, sourceID, coordinate, from, to, row["revision"].JS(),
		coordinateReceiptCurrent{current, source["revision"].JS(), !numberingEqual(alias["change_id"].JS(), changeID)}}, nil
}
