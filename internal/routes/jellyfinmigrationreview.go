package routes

import (
	"regexp"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
)

func migrationInReview(q recordingQueries, id string) (media.Row, error) {
	row, err := migrationStoredRow(q, id)
	if err == nil && scanText(row, "state") != "review" {
		err = api.Fail(409, migrationNotReview)
	}
	return row, err
}

func (h *jellyfinMigration) cancel(r *api.Request, id string) (any, error) {
	if err := h.write(r, func(w *api.Writing) error {
		row, err := migrationStoredRow(w, id)
		if err != nil {
			return err
		}
		if !slices.Contains([]string{"inventory", "review", "applying"}, scanText(row, "state")) {
			return api.Fail(409, migrationNotRunning)
		}
		_, err = w.Exec("UPDATE jellyfin_migrations SET state='cancelled',active=NULL,updated_at=? WHERE id=?", w.Now(), id)
		return err
	}); err != nil {
		return nil, err
	}
	return h.readView(r, id)
}

func (h *jellyfinMigration) revoke(r *api.Request, account string) (any, error) {
	if err := h.write(r, func(w *api.Writing) error {
		result, err := w.Exec("UPDATE jellyfin_migration_activations SET state='revoked' WHERE account_id=? AND state IN ('pending','needs-password')", account)
		if err != nil {
			return err
		}
		n, err := result.RowsAffected()
		if err != nil {
			return err
		}
		if n == 0 {
			return api.Fail(404, "This account is not waiting for a first sign-in.")
		}
		return identityEvent(w, account, w.Profile.ID, "migration-activation-revoked", account, emptyDetail{})
	}); err != nil {
		return nil, err
	}
	var reply any
	err := h.read(r, func(s *api.Scope) error { var err error; reply, err = h.status(s); return err })
	return reply, err
}

func migrationAny(v any) (any, bool) { return v, true }

func migrationDecisionShape(raw any) (*jsjson.Object, error) {
	kind := migrationObjectText(raw, "kind")
	shape := []api.Field{{Name: "kind", Check: api.OneOf("skip", "profile", "new-profile", "new-household")}}
	text := func(name string, min, max int) api.Field {
		return api.Field{Name: name, Check: api.Text(api.Length(min, max))}
	}
	switch kind {
	case "skip":
		return api.StrictShape(raw, shape...)
	case "profile":
		shape = append(shape, text("profileId", 1, 64))
	case "new-profile":
		shape = append(shape, text("accountId", 1, 64), text("name", 0, 40))
	case "new-household":
		shape = append(shape, text("username", 0, 100), text("name", 0, 80))
	default:
		return nil, api.Fail(400, api.MessageInvalidFields)
	}
	shape = append(shape,
		api.Field{Name: "acknowledge", Check: api.Boolean(), Optional: true},
		api.Field{Name: "libraries", Check: api.OneOf("preserve", "broaden"), Optional: true})
	return api.StrictShape(raw, shape...)
}

func (h *jellyfinMigration) chooseUser(r *api.Request, id, ref string, raw any) (any, error) {
	if err := h.write(r, func(w *api.Writing) error {
		wrap, err := api.StrictShape(raw, api.Field{Name: "decision", Check: migrationAny})
		if err != nil {
			return err
		}
		choice, err := migrationDecisionShape(metadataField(wrap, "decision"))
		if err != nil {
			return err
		}
		if _, err := migrationInReview(w, id); err != nil {
			return err
		}
		encoded, err := migrationJSON(choice)
		if err != nil {
			return err
		}
		result, err := w.Exec("UPDATE jellyfin_migration_users SET decision=? WHERE migration_id=? AND ref=?", encoded, id, ref)
		if err != nil {
			return err
		}
		n, err := result.RowsAffected()
		if err != nil {
			return err
		}
		if n == 0 {
			return api.Fail(404, "This person is not part of the migration.")
		}
		_, err = w.Exec("UPDATE jellyfin_migrations SET updated_at=? WHERE id=?", w.Now(), id)
		return err
	}); err != nil {
		return nil, err
	}
	return h.readView(r, id)
}

func (h *jellyfinMigration) chooseOptions(r *api.Request, id string, raw any) (any, error) {
	if err := h.write(r, func(w *api.Writing) error {
		wrap, err := api.StrictShape(raw, api.Field{Name: "options", Check: migrationAny})
		if err != nil {
			return err
		}
		shape := []api.Field{}
		for _, key := range []string{"details", "artwork", "people", "providerIds", "subtitles", "viewing", "favourites", "replaceOlderNative", "classification", "likes"} {
			shape = append(shape, api.Field{Name: key, Check: api.Boolean(), Optional: key == "classification" || key == "likes"})
		}
		options, err := api.StrictShape(metadataField(wrap, "options"), shape...)
		if err != nil {
			return err
		}
		row, err := migrationInReview(w, id)
		if err != nil {
			return err
		}
		likes := migrationFlag(metadataField(options, "likes"))
		if likes && !row["likes_read"].Truthy() {
			return api.Fail(409, "This migration did not read likes from Jellyfin. Start a new migration to bring them across.")
		}
		chosen := jsjson.NewObject()
		for _, key := range options.Keys() {
			if key != "likes" || likes {
				chosen.Set(key, metadataField(options, key))
			}
		}
		result, err := migrationJSON(chosen)
		if err != nil {
			return err
		}
		_, err = w.Exec("UPDATE jellyfin_migrations SET options=?,updated_at=? WHERE id=?", result, w.Now(), id)
		return err
	}); err != nil {
		return nil, err
	}
	return h.readView(r, id)
}

type migrationConfirmResult struct {
	Duplicate bool `json:"duplicate"`
	Migration any  `json:"migration"`
}

var migrationDigestShape = regexp.MustCompile(`^[a-f0-9]{64}$`)

func (h *jellyfinMigration) confirm(r *api.Request, id string, raw any) (any, error) {
	var run media.Row
	var config jellyfinMetadataConfig
	var digest string
	var duplicate bool
	err := h.read(r, func(s *api.Scope) error {
		proof, err := api.StrictShape(raw,
			api.Field{Name: "digest", Check: api.Text(api.Matches(migrationDigestShape))},
			api.Field{Name: "acknowledge", Check: func(v any) (any, bool) { return v, v == true }},
		)
		if err != nil {
			return err
		}
		digest = migrationObjectText(proof, "digest")
		run, err = migrationStoredRow(s, id)
		if err != nil {
			return err
		}
		duplicate = scanText(run, "confirmed_digest") == digest
		if duplicate {
			return nil
		}
		if scanText(run, "state") != "review" {
			return api.Fail(409, migrationNotReview)
		}
		config, err = h.configuration(s)
		return err
	})
	if err != nil {
		return nil, err
	}
	if duplicate {
		view, err := h.readView(r, id)
		return migrationConfirmResult{true, view}, err
	}
	if config.revision != scanText(run, "config_revision") {
		return nil, h.markStale(r, id)
	}
	if err := h.pin(r, config, run); err != nil {
		return nil, err
	}
	source, err := config.migrationUsers(r.Context())
	if err != nil {
		return nil, err
	}
	var changed []migrationChangedUser
	err = h.read(r, func(s *api.Scope) error {
		people, err := migrationReviewedUsers(s, id)
		if err != nil {
			return err
		}
		changed = migrationChangedUsers(run, people, source)
		return nil
	})
	if err != nil {
		return nil, err
	}
	if len(changed) > 0 {
		names := make([]string, 0, len(changed))
		for _, change := range changed {
			names = append(names, change.name)
		}
		return nil, api.Fail(409, strings.Join(names, ", ")+" changed in Jellyfin after the review. Start a new migration; nothing was changed.")
	}
	folders, err := config.migrationLibraries(r.Context())
	if err != nil {
		return nil, err
	}
	err = h.read(r, func(s *api.Scope) error {
		changed, err := migrationChangedLibraries(s, id, folders)
		if err != nil {
			return err
		}
		if !changed {
			return nil
		}
		users, err := migrationReviewedUsers(s, id)
		if err != nil {
			return err
		}
		for _, u := range users {
			if u.decision.Kind != "skip" && !u.row["all_libraries"].Truthy() {
				return api.Fail(409, "Jellyfin’s libraries changed after the review. Start a new migration; nothing was changed.")
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	err = h.write(r, func(w *api.Writing) error {
		live, err := migrationInReview(w, id)
		if err != nil {
			return err
		}
		current, err := h.configuration(w)
		if err != nil {
			return err
		}
		if current.revision != scanText(live, "config_revision") {
			return api.Fail(409, migrationStale)
		}
		view, err := h.view(w, live)
		if err != nil {
			return err
		}
		if view.Digest != digest {
			return api.Fail(409, "Something changed since you reviewed this migration. Review it again; nothing was changed.")
		}
		if !view.CanConfirm {
			message := "This migration cannot be confirmed yet."
			if len(view.Blockers) > 0 {
				message = view.Blockers[0]
			}
			return api.Fail(409, message)
		}
		if scanInt(live, "policy_read") == 1 {
			for _, user := range view.Users {
				if migrationObjectText(user.Decision, "kind") == "skip" {
					continue
				}
				consent, err := migrationJSON(user.Consent)
				if err != nil {
					return err
				}
				if _, err := w.Exec("UPDATE jellyfin_migration_users SET reviewed_consent=? WHERE migration_id=? AND ref=?", consent, id, user.Ref); err != nil {
					return err
				}
			}
		}
		var country any
		if view.Options.Classification {
			country = migrationClassCountry(h.country)
		}
		at := w.Now()
		_, err = w.Exec(`UPDATE jellyfin_migrations SET state='applying',phase='accounts',cursor='{}',
			confirmed_digest=?,confirmed_at=?,updated_at=?,classification_country=? WHERE id=?`, digest, at, at, country, id)
		return err
	})
	if err != nil {
		return nil, err
	}
	view, err := h.readView(r, id)
	return migrationConfirmResult{false, view}, err
}

type migrationChangedUser struct{ ref, name string }

func migrationChangedUsers(run media.Row, reviewed []migrationReviewedUser, current []migrationSourceUser) []migrationChangedUser {
	read := scanInt(run, "policy_read") == 1
	changes := []migrationChangedUser{}
	for _, r := range reviewed {
		if r.decision.Kind == "skip" {
			continue
		}
		row := r.row
		index := slices.IndexFunc(current, func(u migrationSourceUser) bool { return u.id == scanText(row, "source_user_id") })
		if index < 0 {
			changes = append(changes, migrationChangedUser{scanText(row, "ref"), scanText(row, "name")})
			continue
		}
		u := current[index]
		unsupported := slices.Clone(u.unsupported)
		if read {
			unsupported = slices.DeleteFunc(unsupported, func(s string) bool { return s == "playback" })
		}
		libraries, _ := migrationJSON(u.libraries)
		flags, _ := migrationJSON(u.policy)
		blocked, _ := migrationJSON(u.blockUnrated)
		gaps, _ := migrationJSON(unsupported)
		if u.name != scanText(row, "name") || u.administrator != row["administrator"].Truthy() || u.disabled != row["disabled"].Truthy() ||
			u.hasPassword != row["has_password"].Truthy() || !migrationSameInt(u.maxRating, migrationInteger(row, "max_rating")) ||
			!migrationSameInt(u.maxSubRating, migrationInteger(row, "max_sub_rating")) || u.ratingInvalid != row["rating_invalid"].Truthy() ||
			blocked != scanText(row, "block_unrated") || u.policyKnown != row["policy_known"].Truthy() ||
			gaps != scanText(row, "unsupported_policy") || read && flags != scanText(row, "policy_flags") || u.allLibraries != row["all_libraries"].Truthy() ||
			libraries != scanText(row, "libraries") {
			changes = append(changes, migrationChangedUser{scanText(row, "ref"), scanText(row, "name")})
		}
	}
	return changes
}

func migrationSameInt(a, b *int64) bool {
	return a == nil && b == nil || a != nil && b != nil && *a == *b
}

func migrationChangedLibraries(q recordingQueries, id string, current []migrationSourceLibrary) (bool, error) {
	rows, err := scanRows(q, "SELECT library_id,name,locations FROM jellyfin_migration_libraries WHERE migration_id=?", id)
	if err != nil {
		return false, err
	}
	a, b := make([]string, 0, len(rows)), make([]string, 0, len(current))
	for _, row := range rows {
		a = append(a, strings.Join([]string{scanText(row, "library_id"), scanText(row, "name"), scanText(row, "locations")}, "|"))
	}
	for _, folder := range current {
		encoded, err := migrationJSON(folder.locations)
		if err != nil {
			return false, err
		}
		b = append(b, strings.Join([]string{folder.id, folder.name, encoded}, "|"))
	}
	cmp := func(a, b string) int { return slices.Compare(jsstring.Units(a), jsstring.Units(b)) }
	slices.SortFunc(a, cmp)
	slices.SortFunc(b, cmp)
	return !slices.Equal(a, b), nil
}

type migrationActivationView struct {
	AccountID       string  `json:"accountId"`
	AccountName     string  `json:"accountName"`
	Username        string  `json:"username"`
	SourceName      string  `json:"sourceName"`
	State           string  `json:"state"`
	Created         any     `json:"createdAt"`
	Claimed         any     `json:"claimedAt"`
	Provider        *string `json:"signInProvider"`
	Waiting         bool    `json:"waiting"`
	SetupInvitation any     `json:"setupInvitationExpiresAt"`
}

func (h *jellyfinMigration) signInProviders(q recordingQueries) (map[string]string, error) {
	providers := map[string]string{}
	if h.oidc == nil {
		return providers, nil
	}
	rows, err := scanRows(q, `SELECT l.account_id FROM identity_provider_links l JOIN accounts a ON a.id=l.account_id
		WHERE l.issuer=? AND a.disabled=0 AND a.id<>'demo-household'`, h.oidc.Issuer)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		providers[scanText(row, "account_id")] = h.oidc.Name
	}
	return providers, nil
}

func (h *jellyfinMigration) activationViews(s *api.Scope) ([]migrationActivationView, error) {
	providers, err := h.signInProviders(s)
	if err != nil {
		return nil, err
	}
	rows, err := scanRows(s, `SELECT v.*,a.name account_name,a.username,(`+migrationWaiting+`) waiting
		FROM jellyfin_migration_activations v JOIN accounts a ON a.id=v.account_id ORDER BY v.created_at DESC,a.name`)
	if err != nil {
		return nil, err
	}
	out := make([]migrationActivationView, 0, len(rows))
	for _, row := range rows {
		account := scanText(row, "account_id")
		view := migrationActivationView{
			AccountID: account, AccountName: scanText(row, "account_name"), Username: scanText(row, "username"),
			SourceName: scanText(row, "source_name"), State: scanText(row, "state"), Created: row["created_at"].JS(),
			Claimed: row["claimed_at"].JS(), Waiting: row["waiting"].Truthy(),
		}
		if view.Waiting {
			view.Provider = migrationPtr(providers[account])
			invite, err := liveSetupInvitation(s, "account_id", account, s.Now())
			if err != nil {
				return nil, err
			}
			if invite != nil {
				var expiry int64
				if err := s.QueryRow("SELECT expires_at FROM account_setup_invitations WHERE account_id=?", account).Scan(&expiry); err != nil {
					return nil, err
				}
				view.SetupInvitation = expiry
			}
		}
		out = append(out, view)
	}
	return out, nil
}

func (h *jellyfinMigration) status(s *api.Scope) (any, error) {
	config, _ := h.configView(s)
	active, err := migrationFirstRow(s, "SELECT * FROM jellyfin_migrations WHERE active=1")
	if err != nil {
		return nil, err
	}
	var view any
	if active != nil {
		v, err := h.view(s, active)
		if err != nil {
			return nil, err
		}
		view = v
	}
	recent, err := scanRows(s, "SELECT * FROM jellyfin_migrations ORDER BY created_at DESC,rowid DESC LIMIT 10")
	if err != nil {
		return nil, err
	}
	recentViews := make([]any, 0, len(recent))
	for _, r := range recent {
		row := jsjson.NewObject()
		row.Set("id", r["id"].JS())
		row.Set("state", r["state"].JS())
		row.Set("serverName", r["server_name"].JS())
		row.Set("createdAt", r["created_at"].JS())
		row.Set("completedAt", r["completed_at"].JS())
		recentViews = append(recentViews, row)
	}
	activations, err := h.activationViews(s)
	if err != nil {
		return nil, err
	}
	choices, err := scanRows(s, `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.disabled account_disabled,
		EXISTS(SELECT 1 FROM external_identities x WHERE x.source='jellyfin' AND x.kind='user' AND x.server_id=? AND x.native_id=p.id) mapped
		FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE a.id<>'demo-household' ORDER BY a.name,p.rowid`, scanText(active, "server_id"))
	if err != nil {
		return nil, err
	}
	profiles := make([]any, 0, len(choices))
	for _, p := range choices {
		choice := jsjson.NewObject()
		choice.Set("profileId", p["id"].JS())
		choice.Set("name", p["name"].JS())
		choice.Set("accountId", p["account_id"].JS())
		choice.Set("accountName", p["account_name"].JS())
		choice.Set("ageLimit", migrationEffectiveAge(p))
		choice.Set("disabled", p["disabled"].Truthy() || p["account_disabled"].Truthy())
		choice.Set("mapped", active != nil && p["mapped"].Truthy())
		profiles = append(profiles, choice)
	}
	accounts, err := scanRows(s, "SELECT id,name,age_limit FROM accounts WHERE id<>'demo-household' AND disabled=0 ORDER BY name,rowid")
	if err != nil {
		return nil, err
	}
	households := make([]any, 0, len(accounts))
	for _, a := range accounts {
		choice := jsjson.NewObject()
		choice.Set("accountId", a["id"].JS())
		choice.Set("name", a["name"].JS())
		choice.Set("ageLimit", a["age_limit"].JS())
		households = append(households, choice)
	}
	result := jsjson.NewObject()
	result.Set("configuration", config)
	result.Set("active", view)
	result.Set("recent", recentViews)
	result.Set("activations", activations)
	result.Set("profiles", profiles)
	result.Set("households", households)
	return result, nil
}

const migrationPolicyGapLimit = "Some Jellyfin limits were not kept or could not be read; this move does not finish retiring Jellyfin until each listed person is resolved."

func (h *jellyfinMigration) report(q *api.Scope, id string) (any, error) {
	run, err := migrationStoredRow(q, id)
	if err != nil {
		return nil, err
	}
	view, err := h.view(q, run)
	if err != nil {
		return nil, err
	}
	providers, err := h.signInProviders(q)
	if err != nil {
		return nil, err
	}
	people, err := scanRows(q, `SELECT v.account_id,v.source_name,a.name,a.username,v.state
		FROM jellyfin_migration_activations v JOIN accounts a ON a.id=v.account_id
		WHERE v.server_id=? AND `+migrationWaiting+" ORDER BY a.name", scanText(run, "server_id"))
	if err != nil {
		return nil, err
	}
	pending, needs, signsIn := []any{}, []any{}, []any{}
	for _, state := range []string{"pending", "needs-password"} {
		for _, p := range people {
			if scanText(p, "state") != state {
				continue
			}
			user := jsjson.NewObject()
			user.Set("accountName", p["name"].JS())
			user.Set("username", p["username"].JS())
			user.Set("sourceName", p["source_name"].JS())
			if provider := providers[scanText(p, "account_id")]; provider != "" {
				user.Set("activation", state)
				user.Set("provider", provider)
				signsIn = append(signsIn, user)
			} else if state == "pending" {
				pending = append(pending, user)
			} else {
				needs = append(needs, user)
			}
		}
	}
	var copied, local, cast int
	if err := q.QueryRow(`SELECT COALESCE(SUM(origin='copied'),0),COALESCE(SUM(origin='local'),0)
		FROM jellyfin_migration_subtitles s JOIN files f ON f.id=s.file_id WHERE s.migration_id=?`, id).Scan(&copied, &local); err != nil {
		return nil, err
	}
	if err := q.QueryRow("SELECT COUNT(*) FROM jellyfin_migration_person_art WHERE server_id=?", scanText(run, "server_id")).Scan(&cast); err != nil {
		return nil, err
	}
	staged, err := scanRows(q, `SELECT snapshot FROM jellyfin_migration_items WHERE migration_id=? AND match='exact' AND outcome='applied' AND file_id IS NOT NULL`, id)
	if err != nil {
		return nil, err
	}
	var unsupported int
	for _, row := range staged {
		item, err := stagedMigrationItem(scanText(row, "snapshot"))
		if err != nil {
			return nil, err
		}
		for _, subtitle := range item.Subtitles {
			if subtitle.External && migrationSubtitleFormat(subtitle.Codec) == "" {
				unsupported++
			}
		}
	}
	gaps := []any{}
	for _, user := range view.Users {
		if user.Outcome != "applied" {
			continue
		}
		data, err := migrationJSON(user.Policy)
		if err != nil {
			return nil, err
		}
		policy, err := jsjson.Parse(data)
		if err != nil {
			return nil, err
		}
		evidence := migrationObjectText(policy, "evidence")
		notKept, _ := metadataField(policy, "notKept").([]any)
		unread, _ := metadataField(policy, "unread").([]any)
		if evidence != "legacy" && len(notKept) == 0 && len(unread) == 0 {
			continue
		}
		gap := jsjson.NewObject()
		gap.Set("name", user.Name)
		gap.Set("profileName", nil)
		if user.Target != nil {
			gap.Set("profileName", user.Target.ProfileName)
		}
		gap.Set("evidence", evidence)
		gap.Set("notKept", notKept)
		gap.Set("unread", unread)
		gaps = append(gaps, gap)
	}
	limits := []string{
		"Device sign-ins and sessions from Jellyfin are not carried over; every device signs in to Lantern again.",
		"Jellyfin passwords are never exported. People waiting for their first sign-in need Jellyfin to check their password, or a Lantern setup link to choose a new one.",
		"Watched, resume and favourite state is a snapshot; past individual plays are not recreated.",
		"Collections, playlists, chapter images, trickplay and plugin data are not migrated.",
		"Cast photos are copied for the first 20 cast members of each migrated title; crew photos are not.",
	}
	if len(signsIn) > 0 {
		limits = append(limits, "People who sign in with single sign-on are independent of Jellyfin only while that sign-on stays enabled with the same provider. Their Jellyfin activation stays unclaimed and they have no Lantern password until one is set.")
	}
	if len(gaps) > 0 {
		limits = append(limits, migrationPolicyGapLimit)
	}
	subtitles := jsjson.NewObject()
	subtitles.Set("copied", copied)
	subtitles.Set("local", local)
	subtitles.Set("unsupported", unsupported)
	subtitles.Set("awaitingPlayback", copied+local)
	result := jsjson.NewObject()
	result.Set("migrationId", id)
	result.Set("state", view.State)
	result.Set("server", view.Server)
	result.Set("coverage", view.Summary)
	result.Set("users", view.Users)
	result.Set("dependsOnJellyfin", pending)
	result.Set("needsPassword", needs)
	result.Set("signsInWithProvider", signsIn)
	result.Set("subtitles", subtitles)
	result.Set("castPhotos", cast)
	result.Set("limits", limits)
	result.Set("policyGaps", gaps)
	return result, nil
}
