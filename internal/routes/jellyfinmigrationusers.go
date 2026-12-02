package routes

import (
	"fmt"
	"regexp"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/media"
)

const (
	migrationLegacyPolicyProblem = "Lantern did not read this person’s Jellyfin playback, live TV, recording and remote limits. Cancel this move and start a new one so Lantern reads Jellyfin again."
	migrationUntranslatable      = "Map this person to an existing Lantern profile that has an age limit, or leave them out."
	migrationAdministratorTarget = "Lantern administrators always see every library. Remove administrator rights first. Or choose to let this person see every library."
)

var migrationUsername = regexp.MustCompile(`^[a-z0-9][a-z0-9._@-]{2,99}$`)

type migrationUserDecision struct {
	Kind                                        string
	Profile, Account, Username, Name, Libraries string
	Acknowledge                                 bool
	value                                       *jsjson.Object
}

func migrationDecision(raw any) migrationUserDecision {
	v, _ := raw.(*jsjson.Object)
	return migrationUserDecision{
		Kind:        migrationObjectText(v, "kind"),
		Profile:     migrationObjectText(v, "profileId"),
		Account:     migrationObjectText(v, "accountId"),
		Username:    migrationObjectText(v, "username"),
		Name:        migrationObjectText(v, "name"),
		Libraries:   migrationObjectText(v, "libraries"),
		Acknowledge: migrationFlag(metadataField(v, "acknowledge")),
		value:       v,
	}
}

func migrationObjectText(v any, key string) string {
	name, _ := metadataField(v, key).(string)
	return name
}

func migrationUserRef(server, user string) string {
	return api.Digest("jellyfin-migration-user:" + server + ":" + user)[:32]
}

func migrationDefaultDecision(q recordingQueries, server, user string) (*jsjson.Object, error) {
	profile, err := migrationExternalTarget(q, server, "user", user)
	if err != nil {
		return nil, err
	}
	out := jsjson.NewObject()
	if profile == "" {
		out.Set("kind", "skip")
	} else {
		out.Set("kind", "profile")
		out.Set("profileId", profile)
	}
	return out, nil
}

type migrationRatingTranslation struct {
	Kind   string  `json:"kind"`
	Age    *int64  `json:"age"`
	Reason *string `json:"reason"`
}

func migrationStrings(raw string) ([]string, error) {
	out := []string{}
	if raw == "" {
		return out, nil
	}
	data, err := jsjson.Parse(raw)
	if err != nil {
		return nil, err
	}
	items, ok := data.([]any)
	if !ok {
		return nil, api.ErrUnproven
	}
	for _, entry := range items {
		s, ok := entry.(string)
		if !ok {
			return nil, api.ErrUnproven
		}
		out = append(out, s)
	}
	return out, nil
}

func migrationInteger(row media.Row, key string) *int64 {
	if value, ok := number(row[key]); ok {
		v := int64(value)
		return &v
	}
	return nil
}

func migrationTranslateRating(user media.Row) (migrationRatingTranslation, error) {
	if user["rating_invalid"].Truthy() {
		return migrationRatingTranslation{Kind: "untranslatable", Reason: migrationPtr("Jellyfin returned a rating limit Lantern cannot read.")}, nil
	}
	blocked, err := migrationStrings(scanText(user, "block_unrated"))
	if err != nil {
		return migrationRatingTranslation{}, err
	}
	films, series := slices.Contains(blocked, "Movie"), slices.Contains(blocked, "Series")
	blocksAll := films && series
	score := migrationInteger(user, "max_rating")
	if score == nil {
		if !films && !series {
			return migrationRatingTranslation{Kind: "none"}, nil
		}
		age := int64(21)
		if blocksAll {
			return migrationRatingTranslation{"age", &age, migrationPtr("Jellyfin hid unrated films and series. Lantern hides unclassified titles with its highest age limit.")}, nil
		}
		return migrationRatingTranslation{"stricter", &age, migrationPtr("Jellyfin hid some unrated items. Lantern hides every unclassified title, which is stricter.")}, nil
	}
	if *score < 0 || *score > 21 {
		return migrationRatingTranslation{Kind: "untranslatable", Reason: migrationPtr(fmt.Sprintf("Jellyfin's rating level %d (adult, banned or unknown) has no Lantern age limit.", *score))}, nil
	}
	if user["max_sub_rating"].JS() != nil {
		age := max(0, *score-1)
		return migrationRatingTranslation{"stricter", &age, migrationPtr(fmt.Sprintf("Jellyfin allowed only part of rating level %d. Lantern cannot split a level, so it allows ages up to %d.", *score, age))}, nil
	}
	result := migrationRatingTranslation{Kind: "age", Age: score}
	if !blocksAll {
		result.Reason = migrationPtr(fmt.Sprintf("Jellyfin also allowed unrated items; Lantern allows ages up to %d and hides unclassified titles.", *score))
	}
	return result, nil
}

type migrationScopeNarrowing struct {
	ID         string   `json:"id"`
	Name       string   `json:"name"`
	SharedWith []string `json:"sharedWith"`
}

type migrationLibraryScope struct {
	Mode           string                    `json:"mode"`
	Outcome        string                    `json:"outcome"`
	Libraries      []string                  `json:"libraries"`
	Narrowed       []migrationScopeNarrowing `json:"narrowed"`
	UnknownSources int                       `json:"unknownSources"`
}

type migrationNativeLibrary struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type migrationLibraryAssociation struct {
	SourceRef       string                   `json:"sourceRef"`
	SourceName      string                   `json:"sourceName"`
	NativeLibraries []migrationNativeLibrary `json:"nativeLibraries"`
}

func migrationOverlap(a, b string) bool {
	return a == b || strings.HasPrefix(a, strings.TrimSuffix(b, "/")+"/") ||
		strings.HasPrefix(b, strings.TrimSuffix(a, "/")+"/")
}

func migrationLibraryCovers(mapping jellyfinMetadataMapping, library string, locations []string) bool {
	if mapping.parent != nil && *mapping.parent == library {
		return true
	}
	return slices.ContainsFunc(locations, func(location string) bool { return migrationOverlap(mapping.remote, location) })
}

func migrationAssociations(q recordingQueries, migration string, mappings []jellyfinMetadataMapping) ([]migrationLibraryAssociation, error) {
	rows, err := scanRows(q, "SELECT library_id,name,locations FROM jellyfin_migration_libraries WHERE migration_id=? ORDER BY name,library_id", migration)
	if err != nil {
		return nil, err
	}
	out := make([]migrationLibraryAssociation, 0, len(rows))
	for _, row := range rows {
		association := migrationLibraryAssociation{scanText(row, "library_id"), scanText(row, "name"), []migrationNativeLibrary{}}
		locations, err := migrationStrings(scanText(row, "locations"))
		if err != nil {
			return nil, err
		}
		for _, mapping := range mappings {
			if migrationLibraryCovers(mapping, association.SourceRef, locations) {
				association.NativeLibraries = append(association.NativeLibraries, migrationNativeLibrary{mapping.library.ID, mapping.library.Name})
			}
		}
		out = append(out, association)
	}
	return out, nil
}

func migrationPlanScope(q recordingQueries, run string, mappings []jellyfinMetadataMapping, user media.Row, decision migrationUserDecision) (migrationLibraryScope, error) {
	out := migrationLibraryScope{Mode: "unrestricted", Outcome: "unrestricted", Libraries: []string{}, Narrowed: []migrationScopeNarrowing{}}
	known := user["policy_known"].Truthy()
	if known && user["all_libraries"].Truthy() {
		return out, nil
	}
	sources, err := scanRows(q, "SELECT library_id,name,locations FROM jellyfin_migration_libraries WHERE migration_id=?", run)
	if err != nil {
		return out, err
	}
	var permitted []string
	if known {
		permitted, err = migrationStrings(scanText(user, "libraries"))
		if err != nil {
			return out, err
		}
		for _, id := range permitted {
			if !slices.ContainsFunc(sources, func(row media.Row) bool { return id == scanText(row, "library_id") }) {
				out.UnknownSources++
			}
		}
	}
	for _, mapping := range mappings {
		var allowed int
		owners := []string{}
		for _, source := range sources {
			locations, err := migrationStrings(scanText(source, "locations"))
			if err != nil {
				return out, err
			}
			id := scanText(source, "library_id")
			if !migrationLibraryCovers(mapping, id, locations) {
				continue
			}
			if slices.Contains(permitted, id) {
				allowed++
			} else {
				owners = append(owners, scanText(source, "name"))
			}
		}
		if allowed != 0 && len(owners) == 0 {
			out.Libraries = append(out.Libraries, mapping.library.ID)
		}
		if allowed != 0 && len(owners) != 0 {
			out.Narrowed = append(out.Narrowed, migrationScopeNarrowing{mapping.library.ID, mapping.library.Name, owners})
		}
	}
	slices.SortFunc(out.Libraries, func(a, b string) int {
		return strings.Compare(strings.ReplaceAll(a, "-", ""), strings.ReplaceAll(b, "-", ""))
	})
	switch {
	case decision.Libraries == "broaden":
		out.Outcome, out.Libraries = "broadened", []string{}
		return out, nil
	case !known:
		out.Outcome = "unknown-policy"
	case len(out.Narrowed) > 0:
		out.Outcome = "narrowed"
	case len(out.Libraries) > 0:
		out.Outcome = "preserved"
	default:
		out.Outcome = "deny-all"
	}
	out.Mode = "scoped"
	return out, nil
}

type migrationPolicyView struct {
	Evidence   string   `json:"evidence"`
	Kept       []string `json:"kept"`
	NotKept    []string `json:"notKept"`
	Unread     []string `json:"unread"`
	CreatedOff bool     `json:"createdOff"`
}

func migrationReadFlags(user media.Row) (migrationPolicyFlags, bool, error) {
	text, exists := user["policy_flags"].Text()
	if !exists {
		return migrationPolicyFlags{}, false, nil
	}
	raw, err := jsjson.Parse(text)
	if err != nil {
		return migrationPolicyFlags{}, false, err
	}
	flag := func(key string) string {
		s := migrationObjectText(raw, key)
		if s != "on" && s != "off" {
			return "unknown"
		}
		return s
	}
	return migrationPolicyFlags{
		Downloading: flag("contentDownloading"), Hidden: flag("hidden"), LiveTV: flag("liveTvAccess"),
		Management: flag("liveTvManagement"), Playback: flag("mediaPlayback"), Remote: flag("remoteAccess"),
	}, true, nil
}

func migrationCreatesDisabled(user media.Row, flags migrationPolicyFlags, evidence bool) bool {
	return user["disabled"].Truthy() || evidence && flags.Playback != "on"
}

func migrationRecordPermission(q recordingQueries, profile string) (bool, error) {
	return sourceRowExists(q, `SELECT 1 FROM profiles p JOIN accounts a ON a.id=p.account_id
		WHERE p.id=? AND p.can_record AND a.can_record`, profile)
}

func migrationPolicyWarnings(q recordingQueries, user media.Row, decision migrationUserDecision, flags migrationPolicyFlags) ([]string, error) {
	warnings := []string{}
	add := func(flag, off, unknown string) {
		switch flag {
		case "off":
			warnings = append(warnings, off)
		case "unknown":
			warnings = append(warnings, unknown)
		}
	}
	if decision.Kind == "profile" {
		add(flags.Playback, "playback-not-kept", "playback-unread")
		records, err := migrationRecordPermission(q, decision.Profile)
		if err != nil {
			return nil, err
		}
		if records {
			add(flags.Management, "recording-not-kept", "recording-unread")
		}
	} else if !user["disabled"].Truthy() {
		add(flags.Playback, "created-off-playback", "created-off-playback-unread")
	}
	add(flags.LiveTV, "live-tv-not-kept", "live-tv-unread")
	add(flags.Remote, "remote-not-kept", "remote-unread")
	return warnings, nil
}

func migrationUserPolicy(q recordingQueries, user media.Row, decision migrationUserDecision) (any, error) {
	if encoded, ok := user["policy_disposition"].Text(); scanText(user, "outcome") == "applied" && ok {
		return jsjson.Parse(encoded)
	}
	flags, found, err := migrationReadFlags(user)
	out := migrationPolicyView{"legacy", []string{}, []string{}, []string{}, false}
	if err != nil || !found {
		return out, err
	}
	out.Evidence = "read"
	out.Kept = []string{"downloads", "listing"}
	existing := decision.Kind == "profile"
	out.CreatedOff = !existing && decision.Kind != "skip" && migrationCreatesDisabled(user, flags, found)
	if user["disabled"].Truthy() {
		if existing {
			out.NotKept = append(out.NotKept, "disabled")
		} else {
			out.Kept = append(out.Kept, "disabled")
		}
	}
	add := func(limit, flag string) {
		if flag == "off" {
			out.NotKept = append(out.NotKept, limit)
		} else if flag == "unknown" {
			out.Unread = append(out.Unread, limit)
		}
	}
	for _, f := range []struct{ name, flag string }{{"playback", flags.Playback}, {"live-tv", flags.LiveTV}, {"remote", flags.Remote}} {
		if f.flag == "on" {
			continue
		}
		if f.name == "playback" && out.CreatedOff {
			out.Kept = append(out.Kept, f.name)
		} else {
			add(f.name, f.flag)
		}
	}
	if flags.Management != "on" {
		records, err := migrationRecordPermission(q, decision.Profile)
		if err != nil {
			return nil, err
		}
		if existing && records {
			add("recording", flags.Management)
		} else {
			out.Kept = append(out.Kept, "recording")
		}
	}
	unsupported, err := migrationStrings(scanText(user, "unsupported_policy"))
	if err != nil {
		return nil, err
	}
	if slices.Contains(unsupported, "tags") || slices.Contains(unsupported, "schedule") {
		out.NotKept = append(out.NotKept, "tags-schedule")
	}
	slices.Sort(out.Kept)
	return out, nil
}

type migrationUserTarget struct {
	Profile     *string `json:"profileId"`
	ProfileName string  `json:"profileName"`
	AccountName string  `json:"accountName"`
}

type migrationConsent struct {
	Waived []string `json:"waived"`
	Basis  string   `json:"basis"`
}

type migrationDecisionResult struct {
	warnings    []string
	problem     *string
	target      *migrationUserTarget
	translation migrationRatingTranslation
	scope       *migrationLibraryScope
	consent     *migrationConsent
}

type migrationReviewedUser struct {
	row      media.Row
	decision migrationUserDecision
}

var migrationAcknowledgedWarnings = []string{
	"broader-libraries", "less-restrictive-age", "unsupported-policy", "playback-not-kept", "playback-unread",
	"live-tv-not-kept", "live-tv-unread", "remote-not-kept", "remote-unread", "recording-not-kept", "recording-unread",
	"source-disabled-kept-on", "tags-schedule-not-kept",
}

func migrationFirstRow(q recordingQueries, sql string, args ...any) (media.Row, error) {
	rows, err := scanRows(q, sql, args...)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	return rows[0], nil
}

func migrationLocalProfile(q recordingQueries, profile string) (media.Row, error) {
	return migrationFirstRow(q, `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.disabled account_disabled,
		a.can_record account_can_record,a.is_admin account_admin FROM profiles p JOIN accounts a ON a.id=p.account_id
		WHERE p.id=?`, profile)
}

func migrationEffectiveAge(row media.Row) *int64 {
	profile, account := migrationInteger(row, "age_limit"), migrationInteger(row, "account_age_limit")
	if profile == nil {
		return account
	}
	if account == nil || *profile < *account {
		return profile
	}
	return account
}

func migrationConsentBasis(user media.Row, decision migrationUserDecision, facts any, result migrationDecisionResult) (string, error) {
	var scope any
	if x := result.scope; x != nil {
		scope = []any{x.Mode, x.Outcome, x.Libraries, x.Narrowed}
	}
	text := func(key string) string {
		if s, ok := user[key].Text(); ok {
			return s
		}
		return "[]"
	}
	warnings := slices.Clone(result.warnings)
	slices.Sort(warnings)
	return metadataDigest(struct {
		Source      []any                      `json:"source"`
		Decision    string                     `json:"decision"`
		Target      any                        `json:"target"`
		Translation migrationRatingTranslation `json:"translation"`
		Scope       any                        `json:"scope"`
		Warnings    []string                   `json:"warnings"`
	}{
		[]any{scanText(user, "source_user_id"), user["administrator"].Truthy(), user["disabled"].Truthy(),
			user["max_rating"].JS(), user["max_sub_rating"].JS(), user["rating_invalid"].Truthy(), text("block_unrated"),
			user["policy_known"].Truthy(), user["all_libraries"].Truthy(), text("libraries"), text("unsupported_policy"), user["policy_flags"].JS()},
		decision.Kind, facts, result.translation, scope, warnings,
	})
}

func migrationConsentCovers(q recordingQueries, run media.Row, user, profile, basis string, required []string) (bool, error) {
	rows, err := scanRows(q, `SELECT u.consent FROM jellyfin_migration_users u JOIN jellyfin_migrations m ON m.id=u.migration_id
		WHERE m.server_id=? AND u.source_user_id=? AND u.native_profile_id=? AND u.outcome='applied' AND u.consent IS NOT NULL
		AND u.migration_id<>?`, scanText(run, "server_id"), user, profile, scanText(run, "id"))
	if err != nil {
		return false, err
	}
	for _, row := range rows {
		value, err := jsjson.Parse(scanText(row, "consent"))
		if err != nil {
			return false, err
		}
		if migrationObjectText(value, "basis") != basis {
			continue
		}
		waived, _ := metadataField(value, "waived").([]any)
		if !slices.ContainsFunc(required, func(w string) bool { return !slices.Contains(waived, any(w)) }) {
			return true, nil
		}
	}
	return false, nil
}

func migrationCheckUser(q recordingQueries, run media.Row, user migrationReviewedUser, others []migrationReviewedUser, mappings []jellyfinMetadataMapping) (migrationDecisionResult, error) {
	row, decision := user.row, user.decision
	check := migrationDecisionResult{warnings: []string{}}
	translation, err := migrationTranslateRating(row)
	if err != nil {
		return check, err
	}
	check.translation = translation
	if decision.Kind == "skip" {
		return check, nil
	}
	read := scanInt(run, "policy_read") == 1
	legacyBlocked := !read && slices.Contains([]string{"inventory", "review"}, scanText(run, "state"))
	if row["administrator"].Truthy() {
		check.warnings = append(check.warnings, "source-admin")
	}
	if row["disabled"].Truthy() {
		warning := "source-disabled"
		if read && decision.Kind == "profile" {
			warning = "source-disabled-kept-on"
		}
		check.warnings = append(check.warnings, warning)
	}
	scope, err := migrationPlanScope(q, scanText(run, "id"), mappings, row, decision)
	if err != nil {
		return check, err
	}
	check.scope = &scope
	if scope.Outcome == "broadened" {
		check.warnings = append(check.warnings, "broader-libraries")
	}
	if scope.Outcome == "narrowed" {
		check.warnings = append(check.warnings, "narrowed-libraries")
	}
	if translation.Kind == "stricter" {
		check.warnings = append(check.warnings, "stricter-age")
	}
	unsupported, err := migrationStrings(scanText(row, "unsupported_policy"))
	if err != nil {
		return check, err
	}
	if len(unsupported) > 0 {
		warning := "unsupported-policy"
		if read {
			warning = "tags-schedule-not-kept"
		}
		check.warnings = append(check.warnings, warning)
	}
	flags, present, err := migrationReadFlags(row)
	if err != nil {
		return check, err
	}
	if read && present {
		warnings, err := migrationPolicyWarnings(q, row, decision, flags)
		if err != nil {
			return check, err
		}
		check.warnings = append(check.warnings, warnings...)
	}
	server, source := scanText(run, "server_id"), scanText(row, "source_user_id")
	bound, err := migrationExternalTarget(q, server, "user", source)
	if err != nil {
		return check, err
	}
	var facts any
	ref := scanText(row, "ref")
	finish := func(problem string) (migrationDecisionResult, error) {
		acknowledged, waivable := []string{}, []string{}
		for _, w := range check.warnings {
			if slices.Contains(migrationAcknowledgedWarnings, w) {
				acknowledged = append(acknowledged, w)
				if w != "broader-libraries" {
					waivable = append(waivable, w)
				}
			}
		}
		covered := !read && decision.Kind == "profile" && bound == decision.Profile
		if read {
			basis, err := migrationConsentBasis(row, decision, facts, check)
			if err != nil {
				return check, err
			}
			slices.Sort(acknowledged)
			check.consent = &migrationConsent{acknowledged, basis}
			if decision.Kind == "profile" && len(waivable) > 0 {
				covered, err = migrationConsentCovers(q, run, source, decision.Profile, basis, waivable)
				if err != nil {
					return check, err
				}
			}
		}
		if problem == "" && !decision.Acknowledge &&
			(!covered && len(acknowledged) > 0 || slices.Contains(acknowledged, "broader-libraries")) {
			problem = "Confirm that you accept the warnings for this person."
		}
		if legacyBlocked {
			problem = migrationLegacyPolicyProblem
		}
		check.problem = migrationPtr(problem)
		return check, nil
	}
	name := jsstring.Trim(decision.Name)
	if decision.Kind == "profile" {
		profile, err := migrationLocalProfile(q, decision.Profile)
		if err != nil {
			return check, err
		}
		if profile != nil {
			facts = []any{decision.Profile, profile["age_limit"].JS(), profile["account_age_limit"].JS(),
				profile["can_record"].Truthy() && profile["account_can_record"].Truthy(), profile["disabled"].Truthy() || profile["account_disabled"].Truthy()}
		}
		if profile == nil || scanText(profile, "account_id") == api.DemoHousehold {
			return finish("That Lantern profile is not available.")
		}
		check.target = &migrationUserTarget{&decision.Profile, scanText(profile, "name"), scanText(profile, "account_name")}
		if profile["disabled"].Truthy() || profile["account_disabled"].Truthy() {
			return finish("That Lantern profile is disabled. Enable it in Access first.")
		}
		if bound != "" && bound != decision.Profile {
			return finish("This person is already linked to another Lantern profile.")
		}
		held, err := sourceRowExists(q, `SELECT 1 FROM external_identities WHERE source='jellyfin' AND server_id=? AND kind='user'
			AND native_id=? AND external_id<>? LIMIT 1`, server, decision.Profile, source)
		if err != nil {
			return check, err
		}
		if held {
			return finish("That profile is already linked to another Jellyfin user.")
		}
		for _, other := range others {
			if scanText(other.row, "ref") != ref && other.decision.Kind == "profile" && other.decision.Profile == decision.Profile {
				return finish("Another Jellyfin user is mapped to the same profile.")
			}
		}
		age := migrationEffectiveAge(profile)
		if translation.Kind == "untranslatable" && age == nil {
			return finish(*translation.Reason + " " + migrationUntranslatable)
		}
		if translation.Age != nil && (age == nil || *age > *translation.Age) {
			check.warnings = append(check.warnings, "less-restrictive-age")
		}
		native, err := migrationFirstRow(q, "SELECT origin,source_ref,libraries FROM library_access_scopes WHERE subject='profile' AND subject_id=?", decision.Profile)
		if err != nil {
			return check, err
		}
		if native != nil && (scanText(native, "origin") == "native" || scanText(native, "source_ref") != "jellyfin:"+server+":"+source) {
			check.warnings = slices.DeleteFunc(check.warnings, func(w string) bool { return w == "broader-libraries" || w == "narrowed-libraries" })
			scope.Outcome, scope.Narrowed = "kept-native", []migrationScopeNarrowing{}
			scope.Mode = "unrestricted"
			if native["libraries"].JS() != nil {
				scope.Mode = "scoped"
			}
			scope.Libraries, err = migrationStrings(scanText(native, "libraries"))
			if err != nil {
				return check, err
			}
		} else if scope.Mode == "scoped" && profile["account_admin"].Truthy() {
			return finish(migrationAdministratorTarget)
		}
		return finish("")
	}
	if decision.Kind == "new-profile" {
		account, err := migrationFirstRow(q, "SELECT * FROM accounts WHERE id=?", decision.Account)
		if err != nil {
			return check, err
		}
		if account != nil {
			facts = []any{decision.Account, account["age_limit"].JS(), account["disabled"].Truthy()}
		}
		if bound != "" {
			return finish("This person is already linked to a Lantern profile. Choose it.")
		}
		if account == nil || decision.Account == api.DemoHousehold {
			return finish("That household is not available.")
		}
		check.target = &migrationUserTarget{ProfileName: name, AccountName: scanText(account, "name")}
		if account["disabled"].Truthy() {
			return finish("That household is disabled.")
		}
		if translation.Kind == "untranslatable" {
			return finish(*translation.Reason + " " + migrationUntranslatable)
		}
		if scope.Mode == "scoped" && account["is_admin"].Truthy() {
			return finish(migrationAdministratorTarget)
		}
		if name == "" || jsstring.Length(name) > 40 {
			return finish("Give the new profile a name.")
		}
		var enabled int
		if err := q.QueryRow("SELECT COUNT(*) FROM profiles WHERE account_id=? AND disabled=0", decision.Account).Scan(&enabled); err != nil {
			return check, err
		}
		for _, other := range others {
			if scanText(other.row, "ref") == ref || other.decision.Kind != "new-profile" || other.decision.Account != decision.Account {
				continue
			}
			f, found, err := migrationReadFlags(other.row)
			if err != nil {
				return check, err
			}
			if !read || scanText(other.row, "outcome") == "pending" && !migrationCreatesDisabled(other.row, f, found) {
				enabled++
			}
		}
		if !migrationCreatesDisabled(row, flags, present) && enabled+1 > 12 {
			return finish("That household would have more than 12 enabled profiles.")
		}
		return finish("")
	}
	if bound != "" {
		return finish("This person is already linked to a Lantern profile. Choose it.")
	}
	check.target = &migrationUserTarget{ProfileName: name, AccountName: name}
	if translation.Kind == "untranslatable" {
		return finish(*translation.Reason + " " + migrationUntranslatable)
	}
	username := jsunicode.UsernameKey(decision.Username)
	if !migrationUsername.MatchString(username) {
		return finish("Choose a Lantern username of 3–100 letters, digits or . _ @ -")
	}
	if name == "" || jsstring.Length(name) > 80 {
		return finish("Give the new household a name.")
	}
	taken, err := sourceRowExists(q, "SELECT 1 FROM accounts WHERE username=?", username)
	if err != nil {
		return check, err
	}
	if taken {
		return finish("That Lantern username already exists. Choose another one.")
	}
	for _, other := range others {
		if scanText(other.row, "ref") != ref && other.decision.Kind == "new-household" && jsunicode.UsernameKey(other.decision.Username) == username {
			return finish("Two people would get the same Lantern username.")
		}
	}
	if !row["has_password"].Truthy() {
		check.warnings = append(check.warnings, "no-source-password")
	}
	return finish("")
}
