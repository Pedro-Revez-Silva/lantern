package routes

import (
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/media"
)

const migrationPeopleChanged = "Changed or removed in Jellyfin after the review. Start a new migration to bring this person across."
const migrationConsentChanged = "This person’s Jellyfin limits or chosen Lantern profile changed after you confirmed. Start a new migration to bring this person across."

type migrationAppliedCount struct {
	Applied int `json:"applied"`
}

func (h *jellyfinMigration) applyAccounts(r *api.Request, config jellyfinMetadataConfig, run media.Row) (migrationPrepared, error) {
	var prep migrationPrepared
	if err := h.pin(r, config, run); err != nil {
		return prep, err
	}
	people, err := config.migrationUsers(r.Context())
	if err != nil {
		return prep, err
	}
	libraries, err := config.migrationLibraries(r.Context())
	if err != nil {
		return prep, err
	}
	id := scanText(run, "id")
	return migrationPrepared{phase: "titles", cursor: migrationAfter{}, write: func(w *api.Writing) (any, error) {
		users, err := migrationReviewedUsers(w, id)
		if err != nil {
			return nil, err
		}
		changed := migrationChangedUsers(run, users, people)
		changedLibraries, err := migrationChangedLibraries(w, id, libraries)
		if err != nil {
			return nil, err
		}
		result := migrationAppliedCount{}
		read := scanInt(run, "policy_read") == 1
		for _, user := range users {
			row := user.row
			if scanText(row, "outcome") != "pending" {
				continue
			}
			ref := scanText(row, "ref")
			if user.decision.Kind == "skip" {
				if _, err := w.Exec("UPDATE jellyfin_migration_users SET outcome='skipped' WHERE migration_id=? AND ref=?", id, ref); err != nil {
					return nil, err
				}
				continue
			}
			refusal := ""
			var check migrationDecisionResult
			if slices.ContainsFunc(changed, func(user migrationChangedUser) bool { return user.ref == ref }) || changedLibraries && !row["all_libraries"].Truthy() {
				refusal = migrationPeopleChanged
			} else {
				check, err = migrationCheckUser(w, run, user, users, config.mappings)
				if err != nil {
					return nil, err
				}
				if check.problem != nil {
					refusal = *check.problem
				} else if read {
					consent, err := migrationJSON(check.consent)
					if err != nil {
						return nil, err
					}
					if check.consent == nil || consent != scanText(row, "reviewed_consent") {
						refusal = migrationConsentChanged
					}
				}
			}
			if refusal != "" {
				if _, err := w.Exec("UPDATE jellyfin_migration_users SET outcome='refused',outcome_reason=? WHERE migration_id=? AND ref=?", refusal, id, ref); err != nil {
					return nil, err
				}
				continue
			}
			var consent, disposition any
			if read {
				policy, err := migrationUserPolicy(w, row, user.decision)
				if err != nil {
					return nil, err
				}
				disposition, err = migrationJSON(policy)
				if err != nil {
					return nil, err
				}
				consent = row["reviewed_consent"].JS()
			}
			profile, outcome, err := h.applyUser(w, run, user, check)
			if err != nil {
				return nil, err
			}
			if _, err := w.Exec(`UPDATE jellyfin_migration_users SET outcome='applied',native_profile_id=?,library_outcome=?,
				consent=?,policy_disposition=? WHERE migration_id=? AND ref=?`, profile, outcome, consent, disposition, id, ref); err != nil {
				return nil, err
			}
			result.Applied++
		}
		return result, nil
	}}, nil
}

func (h *jellyfinMigration) applyUser(w *api.Writing, run media.Row, user migrationReviewedUser, check migrationDecisionResult) (string, *string, error) {
	server, source := scanText(run, "server_id"), scanText(user.row, "source_user_id")
	sourceRef := "jellyfin:" + server + ":" + source
	var profile, account, activation, event string
	subject := "profile"
	name := jsstring.Trim(user.decision.Name)
	flags, present, err := migrationReadFlags(user.row)
	if err != nil {
		return "", nil, err
	}
	disabled := migrationCreatesDisabled(user.row, flags, present)
	prefs := migrationUserPreferences(user.row)
	switch user.decision.Kind {
	case "profile":
		profile = user.decision.Profile
		local, err := migrationLocalProfile(w, profile)
		if err != nil {
			return "", nil, err
		}
		account = scanText(local, "account_id")
		event = "migration-profile-linked"
	case "new-profile":
		account, profile = user.decision.Account, randomHex(16)
		local, err := migrationFirstRow(w, "SELECT age_limit FROM accounts WHERE id=?", account)
		if err != nil {
			return "", nil, err
		}
		age := check.translation.Age
		ceiling := migrationInteger(local, "age_limit")
		if ceiling != nil && (age == nil || *age > *ceiling) {
			age = ceiling
		}
		_, err = w.Exec(`INSERT INTO profiles (id,account_id,name,avatar,age_limit,can_request,can_record,is_manager,disabled,preferences)
			VALUES (?,?,?,'sage',?,0,0,0,?,?)`, profile, account, name, age, flag(disabled), prefs)
		if err != nil {
			return "", nil, err
		}
		event = "migration-profile-created"
	case "new-household":
		account, profile = randomHex(16), randomHex(16)
		sentinel := "jellyfin-migration-pending:" + randomHex(16)
		activation = "needs-password"
		if user.row["has_password"].Truthy() {
			activation = "pending"
		}
		_, err := w.Exec(`INSERT INTO accounts (id,username,name,password,is_admin,can_request,can_record,disabled,age_limit,external_id)
			VALUES (?,?,?,?,0,0,0,?,?,?)`, account, jsunicode.UsernameKey(user.decision.Username), name, sentinel, flag(disabled), check.translation.Age,
			"jellyfin-migration:"+server+":"+source)
		if err != nil {
			return "", nil, err
		}
		_, err = w.Exec(`INSERT INTO profiles (id,account_id,name,avatar,age_limit,can_request,can_record,is_manager,disabled,preferences)
			VALUES (?,?,?,'amber',NULL,0,0,1,0,?)`, profile, account, name, prefs)
		if err != nil {
			return "", nil, err
		}
		_, err = w.Exec(`INSERT INTO jellyfin_migration_activations (account_id,profile_id,server_id,source_user_id,source_name,state,sentinel,migration_id,created_at)
			VALUES (?,?,?,?,?,?,?,?,?)`, account, profile, server, source, scanText(user.row, "name"), activation, sentinel, scanText(run, "id"), w.Now())
		if err != nil {
			return "", nil, err
		}
		subject, event = "account", "migration-account-created"
	default:
		return "", nil, api.Fail(409, "Nothing is chosen for this person.")
	}
	if err := bindMigrationExternalIdentity(w, h.media, "jellyfin", server, "user", source, profile); err != nil {
		return "", nil, err
	}
	target := profile
	if subject == "account" {
		target = account
	}
	outcome, err := h.applyUserScope(w, subject, target, sourceRef, check.scope)
	if err != nil {
		return "", nil, err
	}
	detail := migrationObject("source", "jellyfin", "sourceName", scanText(user.row, "name"))
	if activation != "" {
		detail.Set("activation", activation)
	}
	detail.Set("libraries", outcome)
	return profile, outcome, identityEvent(w, account, w.Profile.ID, event, target, detail)
}

func migrationUserPreferences(row media.Row) string {
	language := func(key, fallback string) string {
		raw := strings.ToLower(strings.ReplaceAll(scanText(row, key), "_", "-"))
		switch raw {
		case "por":
			return "pt"
		case "eng":
			return "en"
		}
		if migrationLanguage.MatchString(raw) {
			return raw
		}
		return fallback
	}
	text, _ := migrationJSON(migrationObject("subtitleLanguage", language("subtitle_language", "en"), "audioLanguage", language("audio_language", "original")))
	return text
}

func (h *jellyfinMigration) applyUserScope(w *api.Writing, subject, target, source string, scope *migrationLibraryScope) (*string, error) {
	if scope == nil {
		return nil, nil
	}
	if scope.Outcome == "kept-native" {
		return &scope.Outcome, nil
	}
	before, err := migrationFirstRow(w, "SELECT libraries,origin,source_ref,revision FROM library_access_scopes WHERE subject=? AND subject_id=?", subject, target)
	if err != nil {
		return nil, err
	}
	if before != nil && (scanText(before, "origin") == "native" || scanText(before, "source_ref") != source) {
		return migrationPtr("kept-native"), nil
	}
	var next any
	if scope.Mode == "scoped" {
		configured := media.NewResolver(h.media, w).Libraries().Libraries
		for _, id := range scope.Libraries {
			if !slices.ContainsFunc(configured, func(library media.Library) bool { return library.ID == id }) {
				return nil, api.Fail(400, "Choose libraries that exist in Lantern.")
			}
		}
		next, err = migrationJSON(scope.Libraries)
		if err != nil {
			return nil, err
		}
	}
	if next == nil && (before == nil || before["libraries"].IsNull()) {
		return &scope.Outcome, nil
	}
	prior, err := readAccessLibraries(before["libraries"].JS())
	if err != nil {
		return nil, err
	}
	encoded, err := encodeAccessLibraries(prior)
	if err != nil {
		return nil, err
	}
	_, err = w.Exec(`INSERT INTO library_access_scopes (subject,subject_id,libraries,origin,source_ref,revision,updated_by,updated_at)
		VALUES (?,?,?,'jellyfin-migration',?,?,?,?)
		ON CONFLICT(subject,subject_id) DO UPDATE SET libraries=excluded.libraries,origin=excluded.origin,
		source_ref=excluded.source_ref,revision=excluded.revision,updated_by=excluded.updated_by,updated_at=excluded.updated_at`,
		subject, target, next, source, scanInt(before, "revision")+1, w.Profile.ID, w.Now())
	if err != nil {
		return nil, err
	}
	action := "set"
	if next == nil {
		action = "cleared"
	}
	_, err = w.Exec(`INSERT INTO library_access_events (id,subject,subject_id,action,before,after,origin,source_ref,actor_id,at)
		VALUES (?,?,?,?,?,?,'jellyfin-migration',?,?,?)`, randomHex(16), subject, target, action, encoded, next, source, w.Profile.ID, w.Now())
	return &scope.Outcome, err
}
