package routes

import (
	"slices"

	"lantern/internal/api"
	"lantern/internal/media"
)

const migrationFeedbackRows = `SELECT f.rowid,f.*,i.kind,i.title_id,i.match,i.outcome item_outcome,m.native_profile_id,m.outcome user_outcome
	FROM jellyfin_migration_user_feedback f
	JOIN jellyfin_migration_items i ON i.migration_id=f.migration_id AND i.item_id=f.item_id
	JOIN jellyfin_migration_users m ON m.migration_id=f.migration_id AND m.source_user_id=f.source_user_id`

type migrationTastePlan struct {
	Like           int `json:"like"`
	Dislike        int `json:"dislike"`
	Withdraw       int `json:"withdraw"`
	Kept           int `json:"kept"`
	Contradictions int `json:"contradictions"`
	Unsupported    int `json:"unsupported"`
}

type migrationTasteDecision struct {
	outcome, reason, signal string
	owned                   media.Row
}

func migrationTasteSkip(outcome, reason string) migrationTasteDecision {
	return migrationTasteDecision{outcome: outcome, reason: reason}
}

func migrationLibraryHidesTitle(q recordingQueries, profile, account, title string) (bool, error) {
	redirected, err := sourceRowExists(q, "SELECT 1 FROM title_redirects WHERE old_id=?", title)
	if err != nil || redirected {
		return redirected, err
	}
	scopes, err := scanRows(q, `SELECT libraries FROM library_access_scopes WHERE libraries IS NOT NULL AND
		((subject='profile' AND subject_id=?) OR (subject='account' AND subject_id=?))`, profile, account)
	if err != nil || len(scopes) == 0 {
		return false, err
	}
	var allowed []string
	for i, scope := range scopes {
		libraries, err := migrationStrings(scanText(scope, "libraries"))
		if err != nil {
			return false, err
		}
		if i == 0 {
			allowed = libraries
		} else {
			allowed = slices.DeleteFunc(allowed, func(id string) bool { return !slices.Contains(libraries, id) })
		}
	}
	files, err := scanRows(q, "SELECT DISTINCT library_id FROM files WHERE title_id=?", title)
	if err != nil {
		return false, err
	}
	for _, file := range files {
		if library, ok := file["library_id"].Text(); ok && slices.Contains(allowed, library) {
			return false, nil
		}
	}
	return len(files) > 0, nil
}

func migrationPersonStateRefusal(q recordingQueries, profile, title string) (string, error) {
	p, err := migrationLocalProfile(q, profile)
	if err != nil {
		return "", err
	}
	t, err := migrationFirstRow(q, "SELECT age_rating FROM titles WHERE id=?", title)
	if err != nil {
		return "", err
	}
	if p == nil || p["disabled"].Truthy() || p["account_disabled"].Truthy() {
		return "The Lantern profile for this person is no longer available.", nil
	}
	if t == nil {
		return "This Lantern title no longer exists.", nil
	}
	if age := migrationEffectiveAge(p); age != nil && (t["age_rating"].IsNull() || api.Number(t["age_rating"].JS()) > float64(*age)) {
		return "The profile’s age limit hides this title.", nil
	}
	hidden, err := migrationLibraryHidesTitle(q, profile, scanText(p, "account_id"), title)
	if err != nil {
		return "", err
	}
	if hidden {
		return "This person cannot see the library this title is in.", nil
	}
	return "", nil
}

func migrationDecideTaste(q recordingQueries, run, row media.Row, profile string, apply bool) (migrationTasteDecision, error) {
	kind, match := scanText(row, "kind"), scanText(row, "match")
	if kind == "episode" || scanText(row, "type") == "Episode" {
		return migrationTasteSkip("skipped", "Lantern keeps likes per title, so episode likes are not imported."), nil
	}
	if match == "grouped" {
		return migrationTasteSkip("skipped", "Several Jellyfin items match this Lantern item; their likes are not combined."), nil
	}
	if match != "exact" {
		return migrationTasteSkip("skipped", "This item was not matched to a Lantern file."), nil
	}
	if apply {
		if scanText(row, "user_outcome") != "applied" || profile == "" {
			return migrationTasteSkip("skipped", "This person was not imported."), nil
		}
		if scanText(row, "item_outcome") != "applied" {
			return migrationTasteSkip("skipped", "This item was not matched to a Lantern file."), nil
		}
	}
	title := scanText(row, "title_id")
	if profile != "" {
		reason, err := migrationPersonStateRefusal(q, profile, title)
		if err != nil {
			return migrationTasteDecision{}, err
		}
		if reason != "" {
			return migrationTasteSkip("skipped", reason), nil
		}
	}
	signal := ""
	if !row["likes"].IsNull() {
		signal = "dislike"
		if row["likes"].Truthy() {
			signal = "like"
		}
	}
	if signal == "dislike" && row["favorite"].Truthy() {
		return migrationTasteSkip("conflict", "Jellyfin marks this title as a favourite and as disliked, so neither is brought across."), nil
	}
	var native, owned media.Row
	var favourite, chosen bool
	if profile != "" {
		var err error
		native, err = migrationFirstRow(q, "SELECT signal FROM recommendation_feedback WHERE profile_id=? AND title_id=?", profile, title)
		if err != nil {
			return migrationTasteDecision{}, err
		}
		favourite, err = sourceRowExists(q, "SELECT 1 FROM favorites WHERE profile_id=? AND title_id=?", profile, title)
		if err != nil {
			return migrationTasteDecision{}, err
		}
		owned, err = migrationFirstRow(q, "SELECT * FROM jellyfin_migration_feedback WHERE profile_id=? AND title_id=?", profile, title)
		if err != nil {
			return migrationTasteDecision{}, err
		}
		chosen, err = sourceRowExists(q, `SELECT 1 FROM taste_choice_events WHERE profile_id=? AND (title_id=?
			OR title_id IN (SELECT old_id FROM title_redirects WHERE title_id=?)) LIMIT 1`, profile, title, title)
		if err != nil {
			return migrationTasteDecision{}, err
		}
	}
	live := scanText(owned, "state") == "owned" && scanText(owned, "server_id") == scanText(run, "server_id") && scanText(owned, "source_user_id") == scanText(row, "source_user_id")
	blocked := owned != nil && scanText(owned, "state") != "withdrawn" && !live || chosen
	stillOwned := native != nil && live && !chosen && scanText(native, "signal") == scanText(owned, "signal")
	if signal == "" {
		if stillOwned {
			return migrationTasteDecision{"withdrawn", "Jellyfin no longer has this like or dislike, so the one an earlier move added is removed.", "", owned}, nil
		}
		if live || blocked {
			return migrationTasteSkip("kept", "Jellyfin no longer has this like or dislike, but it was changed in Lantern, so it is kept."), nil
		}
		return migrationTasteSkip("skipped", "Jellyfin has no like or dislike for this title."), nil
	}
	const protectsFavourite = "This profile has the title as a favourite, so the dislike is not added."
	if native == nil {
		if live || blocked {
			return migrationTasteSkip("kept", "This was removed in Lantern after an earlier move. It stays removed."), nil
		}
		if signal == "dislike" && favourite {
			return migrationTasteSkip("kept", protectsFavourite), nil
		}
		return migrationTasteDecision{"applied", "Added from Jellyfin.", signal, nil}, nil
	}
	if scanText(native, "signal") == signal {
		return migrationTasteSkip("already", "Lantern already has this."), nil
	}
	if !stillOwned {
		return migrationTasteSkip("kept", "Lantern has a different choice for this profile. It is kept."), nil
	}
	if signal == "dislike" && favourite {
		return migrationTasteSkip("kept", protectsFavourite), nil
	}
	return migrationTasteDecision{"applied", "Updated a like or dislike that an earlier move added.", signal, owned}, nil
}

func plannedMigrationTaste(q recordingQueries, run media.Row, users []migrationReviewedUser) (migrationTastePlan, error) {
	var out migrationTastePlan
	for _, user := range users {
		if user.decision.Kind == "skip" {
			continue
		}
		profile := ""
		if user.decision.Kind == "profile" {
			profile = user.decision.Profile
		}
		rows, err := scanRows(q, migrationFeedbackRows+" WHERE f.migration_id=? AND f.source_user_id=? ORDER BY f.rowid",
			scanText(run, "id"), scanText(user.row, "source_user_id"))
		if err != nil {
			return out, err
		}
		for _, row := range rows {
			decision, err := migrationDecideTaste(q, run, row, profile, false)
			if err != nil {
				return out, err
			}
			switch decision.outcome {
			case "applied":
				if decision.signal == "like" {
					out.Like++
				} else {
					out.Dislike++
				}
			case "withdrawn":
				out.Withdraw++
			case "conflict":
				out.Contradictions++
			case "skipped":
				out.Unsupported++
			default:
				out.Kept++
			}
		}
	}
	return out, nil
}
