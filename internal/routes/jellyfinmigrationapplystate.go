package routes

import (
	"math"
	"strings"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

const migrationStateMatch = `SELECT u.rowid,u.*,i.kind,i.title_id,i.episode_id,i.match,i.outcome item_outcome,i.snapshot,
	m.native_profile_id,m.outcome user_outcome FROM jellyfin_migration_user_items u
	JOIN jellyfin_migration_items i ON i.migration_id=u.migration_id AND i.item_id=u.item_id
	JOIN jellyfin_migration_users m ON m.migration_id=u.migration_id AND m.source_user_id=u.source_user_id`

type migrationStateOutcome struct{ status, reason string }
type migrationStateCounts struct {
	Applied int `json:"applied"`
	Kept    int `json:"kept"`
	Skipped int `json:"skipped"`
}

func (h *jellyfinMigration) applyViewing(r *api.Request, run media.Row, options jellyfinMigrationOptions, after int64) (migrationPrepared, error) {
	id := scanText(run, "id")
	var rows []media.Row
	err := h.read(r, func(s *api.Scope) error {
		var err error
		rows, err = scanRows(s, migrationStateMatch+" WHERE u.migration_id=? AND u.outcome='pending' AND u.rowid>? ORDER BY u.rowid LIMIT 200", id, after)
		return err
	})
	if err != nil {
		return migrationPrepared{}, err
	}
	if len(rows) == 0 {
		if options.likes() {
			return migrationSimpleStep("taste", migrationAfter{}, false, migrationAppliedCount{}), nil
		}
		return migrationSimpleStep("done", emptyDetail{}, true, migrationAppliedCount{}), nil
	}
	return migrationPrepared{phase: "viewing", cursor: migrationAfter{int64(scanInt(rows[len(rows)-1], "rowid"))}, write: func(w *api.Writing) (any, error) {
		counts := migrationStateCounts{}
		for _, row := range rows {
			profile := scanText(row, "native_profile_id")
			mark := func(outcome, reason string) error {
				_, err := w.Exec("UPDATE jellyfin_migration_user_items SET outcome=?,outcome_reason=? WHERE migration_id=? AND source_user_id=? AND item_id=?",
					outcome, reason, id, scanText(row, "source_user_id"), scanText(row, "item_id"))
				return err
			}
			if scanText(row, "user_outcome") != "applied" || profile == "" {
				counts.Skipped++
				if err := mark("skipped", "This person was not imported."); err != nil {
					return nil, err
				}
				continue
			}
			match := scanText(row, "match")
			if match != "exact" || scanText(row, "item_outcome") != "applied" {
				counts.Skipped++
				reason := "This item was not matched to a Lantern file."
				if match == "grouped" {
					reason = "Several Jellyfin items match this Lantern item; their states are not combined."
				}
				if err := mark("skipped", reason); err != nil {
					return nil, err
				}
				continue
			}
			item, err := stagedMigrationItem(scanText(row, "snapshot"))
			if err != nil {
				return nil, err
			}
			favorite := row["favorite"].Truthy()
			contradicted := false
			if options.likes() && options.Favourites && favorite {
				contradicted, err = sourceRowExists(w, `SELECT 1 FROM jellyfin_migration_user_feedback WHERE migration_id=? AND source_user_id=? AND item_id=? AND likes=0 AND favorite=1`,
					id, scanText(row, "source_user_id"), scanText(row, "item_id"))
				if err != nil {
					return nil, err
				}
			}
			result, err := applyMigrationState(w, run, row, profile, item.RuntimeTicks, options, favorite && !contradicted)
			if err != nil {
				return nil, err
			}
			if contradicted {
				result = append(result, migrationStateOutcome{"skipped", "Jellyfin marks this title as a favourite and as disliked, so neither is brought across."})
			}
			status := "skipped"
			reasons := make([]string, 0, len(result))
			for _, outcome := range result {
				reasons = append(reasons, outcome.reason)
				if outcome.status == "applied" {
					status = "applied"
				} else if outcome.status == "kept" && status != "applied" {
					status = "kept"
				}
			}
			switch status {
			case "applied":
				counts.Applied++
			case "kept":
				counts.Kept++
			default:
				counts.Skipped++
			}
			if err := mark(status, strings.Join(reasons, " ")); err != nil {
				return nil, err
			}
		}
		return counts, nil
	}}, nil
}

type migrationStateWrite struct {
	w                             *api.Writing
	run, row                      media.Row
	profile, title, item, episode string
}

func (x migrationStateWrite) prior(kind string) (media.Row, error) {
	return migrationFirstRow(x.w, `SELECT * FROM jellyfin_migration_state WHERE profile_id=? AND server_id=? AND source_user_id=? AND item_id=? AND kind=?`,
		x.profile, scanText(x.run, "server_id"), scanText(x.row, "source_user_id"), x.item, kind)
}

func (x migrationStateWrite) record(kind string, position, duration, completed any) error {
	_, err := x.w.Exec(`INSERT INTO jellyfin_migration_state (profile_id,server_id,source_user_id,item_id,kind,title_id,position,duration,completed,play_count,source_last_played_at,migration_id,applied_at)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(profile_id,server_id,source_user_id,item_id,kind) DO UPDATE SET title_id=excluded.title_id,
		position=excluded.position,duration=excluded.duration,completed=excluded.completed,play_count=excluded.play_count,
		source_last_played_at=excluded.source_last_played_at,migration_id=excluded.migration_id,applied_at=excluded.applied_at`,
		x.profile, scanText(x.run, "server_id"), scanText(x.row, "source_user_id"), x.item, kind, x.title, position, duration, completed, x.row["play_count"].JS(),
		x.row["last_played_at"].JS(), scanText(x.run, "id"), x.w.Now())
	return err
}

func applyMigrationState(w *api.Writing, run, row media.Row, profile string, runtime *int64, options jellyfinMigrationOptions, favorite bool) ([]migrationStateOutcome, error) {
	title := scanText(row, "title_id")
	itemType := scanText(row, "type")
	x := migrationStateWrite{w: w, run: run, row: row, profile: profile, title: title, item: title}
	if scanText(row, "kind") == "episode" {
		x.episode = scanText(row, "episode_id")
		x.item = x.episode
	}
	played := row["played"].Truthy()
	position := api.Number(row["position_ticks"].JS()) / 10_000_000
	outcomes := []migrationStateOutcome{}
	wantsProgress := itemType != "Series" && (played || position > 0)
	refusal, err := migrationPersonStateRefusal(w, profile, title)
	if err != nil {
		return nil, err
	}
	if refusal != "" {
		for _, wants := range []bool{wantsProgress, favorite} {
			if wants {
				outcomes = append(outcomes, migrationStateOutcome{"skipped", refusal})
			}
		}
		return outcomes, nil
	}
	if wantsProgress {
		out, err := x.progress(options, played, position, runtime)
		if err != nil {
			return nil, err
		}
		outcomes = append(outcomes, out)
	}
	if favorite {
		out, err := x.favorite(options.Favourites, itemType)
		if err != nil {
			return nil, err
		}
		outcomes = append(outcomes, out)
	}
	return outcomes, nil
}

func migrationEpisodeRanged(q recordingQueries, episode string) (bool, error) {
	if episode == "" {
		return false, nil
	}
	return sourceRowExists(q, `SELECT 1 WHERE EXISTS(SELECT 1 FROM episode_file_segments WHERE episode_id=?)
		OR EXISTS(SELECT 1 FROM episode_part_sets WHERE episode_id=?)`, episode, episode)
}

func (x migrationStateWrite) duration(ranged bool, runtime *int64) (float64, error) {
	if !ranged && runtime != nil && *runtime > 0 {
		return float64(*runtime) / 10_000_000, nil
	}
	query, arg := "SELECT COALESCE(MAX(duration),0) FROM files WHERE title_id=? AND episode_id IS NULL AND present=1", x.title
	if x.episode != "" {
		query, arg = "SELECT COALESCE(MAX(duration),0) FROM files WHERE episode_id=? AND present=1", x.episode
	}
	var duration float64
	if err := x.w.QueryRow(query, arg).Scan(&duration); err != nil {
		return 0, err
	}
	if duration != 0 || x.episode != "" {
		return duration, nil
	}
	err := x.w.QueryRow("SELECT COALESCE(duration,0) FROM titles WHERE id=?", x.title).Scan(&duration)
	return duration, err
}

func (x migrationStateWrite) progress(options jellyfinMigrationOptions, played bool, position float64, runtime *int64) (migrationStateOutcome, error) {
	skip := func(reason string) (migrationStateOutcome, error) {
		return migrationStateOutcome{"skipped", reason}, nil
	}
	if !options.Viewing {
		return skip("Viewing state was not chosen.")
	}
	ranged, err := migrationEpisodeRanged(x.w, x.episode)
	if err != nil {
		return migrationStateOutcome{}, err
	}
	duration, err := x.duration(ranged, runtime)
	if err != nil {
		return migrationStateOutcome{}, err
	}
	if !played {
		if ranged {
			return skip("This episode plays from a reviewed part of a file, so a partial position cannot be placed.")
		}
		upgraded, err := sourceRowExists(x.w, "SELECT 1 FROM media_default_promotions WHERE title_id=? AND item_id=?", x.title, x.item)
		if err != nil {
			return migrationStateOutcome{}, err
		}
		if upgraded {
			return skip("This item has a reviewed version upgrade; a partial position cannot be assigned to a version.")
		}
		if duration <= 0 {
			return skip("The runtime is unknown, so the resume position cannot be placed.")
		}
		if position > duration+1 {
			return skip("The resume position is beyond the Lantern runtime.")
		}
		position = math.Min(position, duration)
	} else {
		position = duration
	}
	native, err := migrationFirstRow(x.w, "SELECT * FROM progress WHERE profile_id=? AND item_id=?", x.profile, x.item)
	if err != nil {
		return migrationStateOutcome{}, err
	}
	earlier, err := x.prior("progress")
	if err != nil {
		return migrationStateOutcome{}, err
	}
	source := scanText(x.row, "last_played_at")
	sourceTime, sourceKnown := jsdate.ParseSourceTimestamp(source)
	clock := x.w.Now()
	if sourceKnown && !math.IsNaN(sourceTime) {
		clock = int64(sourceTime)
	}
	write := func(reason string) (migrationStateOutcome, error) {
		at := time.UnixMilli(clock).UTC().Format("2006-01-02 15:04:05")
		_, err := x.w.Exec(`INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed,activity_order,updated_at) VALUES (?,?,?,?,?,?,0,?)
			ON CONFLICT(profile_id,item_id) DO UPDATE SET position=excluded.position,duration=excluded.duration,completed=excluded.completed,
			activity_order=0,updated_at=excluded.updated_at`, x.profile, x.item, x.title, position, duration, flag(played), at)
		if err != nil {
			return migrationStateOutcome{}, err
		}
		return migrationStateOutcome{"applied", reason}, x.record("progress", position, duration, flag(played))
	}
	if native == nil {
		if played {
			return write("Marked watched.")
		}
		return write("Resume position set.")
	}
	previous := api.Number(native["position"].JS())
	same := native["completed"].Truthy() == played && (played || math.Abs(previous-position) < 1)
	if same {
		if earlier == nil {
			err = x.record("progress", position, duration, flag(played))
		}
		return migrationStateOutcome{"already", "Lantern already has this state."}, err
	}
	imported := earlier != nil && scanInt(native, "activity_order") == 0 && native["completed"].Truthy() == earlier["completed"].Truthy() &&
		math.Abs(previous-api.Number(earlier["position"].JS())) < 0.5
	if imported {
		if source != "" && source > scanText(earlier, "source_last_played_at") {
			return write("Updated state imported earlier with newer Jellyfin state.")
		}
		return migrationStateOutcome{"already", "An earlier migration set this and Jellyfin is not newer."}, nil
	}
	if options.ReplaceOlderNative && sourceKnown {
		nativeTime, known := jsdate.ParseSourceTimestamp(strings.Replace(scanText(native, "updated_at"), " ", "T", 1) + "Z")
		if known && sourceTime > nativeTime {
			return write("Replaced older Lantern state with newer Jellyfin state.")
		}
	}
	return migrationStateOutcome{"kept", "Lantern has different or newer state for this profile. It is kept."}, nil
}

func (x migrationStateWrite) favorite(wanted bool, itemType string) (migrationStateOutcome, error) {
	switch {
	case !wanted:
		return migrationStateOutcome{"skipped", "Favourites were not chosen."}, nil
	case itemType == "Episode":
		return migrationStateOutcome{"skipped", "Lantern keeps favourites per title, so episode favourites are not imported."}, nil
	}
	found, err := sourceRowExists(x.w, "SELECT 1 FROM favorites WHERE profile_id=? AND title_id=?", x.profile, x.title)
	if err != nil {
		return migrationStateOutcome{}, err
	}
	prior, err := x.prior("favorite")
	if err != nil {
		return migrationStateOutcome{}, err
	}
	if found {
		if prior == nil {
			err = x.record("favorite", nil, nil, nil)
		}
		return migrationStateOutcome{"already", "Already a favourite."}, err
	}
	if prior != nil {
		return migrationStateOutcome{"kept", "This favourite was removed in Lantern after an earlier migration. It stays removed."}, nil
	}
	if _, err := x.w.Exec("INSERT INTO favorites (profile_id,title_id) VALUES (?,?)", x.profile, x.title); err != nil {
		return migrationStateOutcome{}, err
	}
	return migrationStateOutcome{"applied", "Added to favourites."}, x.record("favorite", nil, nil, nil)
}

func (h *jellyfinMigration) applyTasteBatch(r *api.Request, run media.Row, after int64) (migrationPrepared, error) {
	id := scanText(run, "id")
	var rows []media.Row
	err := h.read(r, func(s *api.Scope) error {
		var err error
		rows, err = scanRows(s, migrationFeedbackRows+" WHERE f.migration_id=? AND f.outcome='pending' AND f.rowid>? ORDER BY f.rowid LIMIT 200", id, after)
		return err
	})
	if err != nil {
		return migrationPrepared{}, err
	}
	if len(rows) == 0 {
		return migrationSimpleStep("done", emptyDetail{}, true, migrationAppliedCount{}), nil
	}
	return migrationPrepared{phase: "taste", cursor: migrationAfter{int64(scanInt(rows[len(rows)-1], "rowid"))}, write: func(w *api.Writing) (any, error) {
		counts := jsjson.NewObject()
		for _, row := range rows {
			profile := scanText(row, "native_profile_id")
			decision, err := migrationDecideTaste(w, run, row, profile, true)
			if err != nil {
				return nil, err
			}
			if err := writeMigrationTaste(w, run, row, profile, decision); err != nil {
				return nil, err
			}
			if _, err := w.Exec(`UPDATE jellyfin_migration_user_feedback SET outcome=?,outcome_reason=? WHERE migration_id=? AND source_user_id=? AND item_id=?`,
				decision.outcome, decision.reason, id, scanText(row, "source_user_id"), scanText(row, "item_id")); err != nil {
				return nil, err
			}
			migrationAddCount(counts, decision.outcome, 1)
		}
		return counts, nil
	}}, nil
}

func writeMigrationTaste(w *api.Writing, run, row media.Row, profile string, decision migrationTasteDecision) error {
	id, title := scanText(run, "id"), scanText(row, "title_id")
	at := w.Now()
	switch decision.outcome {
	case "withdrawn":
		if _, err := w.Exec("DELETE FROM recommendation_feedback WHERE profile_id=? AND title_id=? AND signal=?", profile, title, scanText(decision.owned, "signal")); err != nil {
			return err
		}
		_, err := w.Exec("UPDATE jellyfin_migration_feedback SET state='withdrawn',migration_id=?,applied_at=? WHERE profile_id=? AND title_id=? AND state='owned'", id, at, profile, title)
		return err
	case "applied":
		if decision.owned != nil {
			if _, err := w.Exec("UPDATE recommendation_feedback SET signal=?,updated_at=? WHERE profile_id=? AND title_id=? AND signal=?", decision.signal, at, profile, title, scanText(decision.owned, "signal")); err != nil {
				return err
			}
		} else {
			if _, err := w.Exec("INSERT INTO recommendation_feedback (profile_id,title_id,signal,updated_at) VALUES (?,?,?,?)", profile, title, decision.signal, at); err != nil {
				return err
			}
		}
		_, err := w.Exec(`INSERT INTO jellyfin_migration_feedback (profile_id,title_id,server_id,source_user_id,item_id,signal,migration_id,applied_at)
			VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(profile_id,title_id) DO UPDATE SET server_id=excluded.server_id,source_user_id=excluded.source_user_id,
			item_id=excluded.item_id,signal=excluded.signal,migration_id=excluded.migration_id,applied_at=excluded.applied_at,state='owned'
			WHERE jellyfin_migration_feedback.state<>'released'`, profile, title, scanText(run, "server_id"), scanText(row, "source_user_id"), scanText(row, "item_id"), decision.signal, id, at)
		return err
	}
	return nil
}
