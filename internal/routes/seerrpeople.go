package routes

import (
	"regexp"
	"slices"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/media"
)

const seerrPersonMissing = "This Seerr person is not part of this move."

var seerrLocalUsername = regexp.MustCompile(`^[a-z0-9][a-z0-9._@-]{2,99}$`)
var seerrNativeID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,100}$`)

type seerrUserDecision struct {
	kind, profile, account, name, username string
	age                                    any
	history                                bool
}

func (d seerrUserDecision) newTarget() bool {
	return d.kind == "new-profile" || d.kind == "new-household"
}

func (d seerrUserDecision) object() *jsjson.Object {
	result := seerrObject("kind", d.kind)
	switch d.kind {
	case "profile":
		result.Set("profileId", d.profile)
	case "new-household":
		result.Set("username", d.username)
		result.Set("name", d.name)
		result.Set("ageLimit", d.age)
	case "new-profile":
		result.Set("accountId", d.account)
		result.Set("name", d.name)
		result.Set("ageLimit", d.age)
	}
	if d.history {
		result.Set("historyWithoutRequestPermission", true)
	}
	return result
}

func seerrDecisionFromValue(value any) seerrUserDecision {
	return seerrUserDecision{
		kind: arrText(value, "kind"), profile: arrText(value, "profileId"), account: arrText(value, "accountId"),
		name: arrText(value, "name"), username: arrText(value, "username"), age: arrValue(value, "ageLimit"),
		history: arrFlag(value, "historyWithoutRequestPermission"),
	}
}

func seerrDecisionOf(row media.Row) (seerrUserDecision, error) {
	if row == nil {
		return seerrUserDecision{kind: "skip"}, nil
	}
	value, err := jsjson.Parse(scanText(row, "decision"))
	return seerrDecisionFromValue(value), err
}

func seerrDecisionInput(r *api.Request) (seerrUserDecision, error) {
	var zero seerrUserDecision
	raw, err := r.ReadJSON()
	if err != nil {
		return zero, err
	}
	if err := r.Read(metadataAdministrator); err != nil {
		return zero, err
	}
	value, err := api.StrictShape(raw, arrField("decision", seerrAny))
	if err != nil {
		return zero, api.Fail(400, "This request is not valid.")
	}
	decision := arrValue(value, "decision")
	kind := arrText(decision, "kind")
	fields := []api.Field{arrField("kind", api.OneOf(kind))}
	history := arrOptional("historyWithoutRequestPermission", api.Boolean())
	age := arrField("ageLimit", api.Nullable(api.Integer(0, 21)))
	switch kind {
	case "skip":
	case "profile":
		fields = append(fields, arrField("profileId", api.Text(api.Matches(seerrNativeID))), history)
	case "new-household":
		fields = append(fields, arrField("username", api.Text(api.Length(1, 100))), arrField("name", api.Text(api.Length(1, 80))), age, history)
	case "new-profile":
		fields = append(fields, arrField("accountId", api.Text(api.Matches(seerrNativeID))), arrField("name", api.Text(api.Length(1, 40))), age, history)
	default:
		return zero, api.Fail(400, "This request is not valid.")
	}
	parsed, err := api.StrictShape(decision, fields...)
	if err != nil {
		return zero, api.Fail(400, "This request is not valid.")
	}
	result := seerrDecisionFromValue(parsed)
	result.username = jsunicode.UsernameKey(result.username)
	result.name = jsstring.Trim(result.name)
	return result, nil
}

type seerrIdentityScope struct {
	instance, jellyfin string
}

func seerrScopeOf(config arrSeerrConfig) seerrIdentityScope {
	return seerrIdentityScope{config.instance, config.jellyfinServer}
}

func seerrEarlierProfile(s *api.Scope, instance, user string) (string, error) {
	return lookupSeerrPerson(s, "seerr", instance, user)
}

func lookupSeerrPerson(s *api.Scope, source, server, user string) (string, error) {
	if server == "" || user == "" {
		return "", nil
	}
	row, err := firstRow(s, `SELECT native_id FROM external_identities
		WHERE source=? AND server_id=? AND kind='user' AND external_id=?`, source, server, user)
	return scanText(row, "native_id"), err
}

func seerrProvableJellyfin(user media.Row) string {
	if scanText(user, "kind") == "jellyfin" {
		return scanText(user, "jellyfin_user_id")
	}
	return ""
}

func seerrJellyfinUsers(s *api.Scope, server, profile string) ([]string, error) {
	ids := []string{}
	if server == "" || profile == "" {
		return ids, nil
	}
	rows, err := scanAll(s, `SELECT external_id FROM external_identities
		WHERE source='jellyfin' AND server_id=? AND kind='user' AND native_id=? ORDER BY external_id`, server, profile)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		ids = append(ids, scanText(row, "external_id"))
	}
	return ids, nil
}

func seerrJellyfinBasis(s *api.Scope, scope seerrIdentityScope, user media.Row, profile string) (string, error) {
	id := seerrProvableJellyfin(user)
	local, err := lookupSeerrPerson(s, "jellyfin", scope.jellyfin, id)
	if err != nil {
		return "", err
	}
	external, err := seerrJellyfinUsers(s, scope.jellyfin, profile)
	if err != nil {
		return "", err
	}
	return seerrJSON([]any{downloadNullable(scope.jellyfin), downloadNullable(id), downloadNullable(local), external}), nil
}

func seerrIdentityProblem(s *api.Scope, scope seerrIdentityScope, user media.Row, profile string) (string, error) {
	source := scanText(user, "source_user_id")
	earlier, err := seerrEarlierProfile(s, scope.instance, source)
	if err != nil {
		return "", err
	}
	if earlier != "" && earlier != profile {
		return "An earlier move linked this Seerr person to another profile.", nil
	}
	taken, err := firstRow(s, `SELECT external_id FROM external_identities
		WHERE source='seerr' AND server_id=? AND kind='user' AND native_id=?`, scope.instance, profile)
	if err != nil {
		return "", err
	}
	if taken != nil && scanText(taken, "external_id") != source {
		return "This profile is already linked to another Seerr person.", nil
	}
	id := seerrProvableJellyfin(user)
	if scope.jellyfin == "" || id == "" {
		return "", nil
	}
	target, err := lookupSeerrPerson(s, "jellyfin", scope.jellyfin, id)
	if err != nil {
		return "", err
	}
	if target != "" && target != profile {
		return "This Seerr person’s Jellyfin account is linked to another Lantern profile.", nil
	}
	ids, err := seerrJellyfinUsers(s, scope.jellyfin, profile)
	if err != nil {
		return "", err
	}
	if slices.ContainsFunc(ids, func(other string) bool { return other != id }) {
		return "This profile is linked to a different Jellyfin person.", nil
	}
	return "", nil
}

func seerrIdentityNotice(s *api.Scope, scope seerrIdentityScope, user media.Row, earlier string) (any, error) {
	id := seerrProvableJellyfin(user)
	if id == "" || earlier != "" {
		return nil, nil
	}
	if scope.jellyfin == "" {
		return "jellyfin-proof-unavailable", nil
	}
	target, err := lookupSeerrPerson(s, "jellyfin", scope.jellyfin, id)
	if target == "" && err == nil {
		return "jellyfin-not-linked", nil
	}
	return nil, err
}

func seerrCreateBlocked(earlier, kind, jellyfinUser string) string {
	switch {
	case earlier != "":
		return "An earlier move linked this Seerr person to a Lantern profile. Choose that profile."
	case kind == "jellyfin" || jellyfinUser != "":
		return "This is a Jellyfin person in Seerr. Bring them across with Move from Jellyfin first, so their Jellyfin limits come with them, then link that profile here."
	case kind != "local":
		return "Only people with a local Seerr account can get a new Lantern household or profile here. Link this person to an existing profile, or leave them out."
	default:
		return ""
	}
}

func seerrAccount(s *api.Scope, id string, enabled bool) (media.Row, error) {
	query := "SELECT * FROM accounts WHERE id=?"
	if enabled {
		query += " AND id<>'demo-household' AND disabled=0"
	}
	return firstRow(s, query, id)
}

func seerrEnabledProfiles(s *api.Scope, account any) (int, error) {
	return bindingCount(s, "SELECT COUNT(*) n FROM profiles WHERE account_id=? AND disabled=0", account)
}

func seerrAccountLibraries(s *api.Scope, account string) ([]string, error) {
	exists, err := tablePresent(s, "library_access_scopes")
	if err != nil || !exists {
		return nil, err
	}
	row, err := firstRow(s, `SELECT libraries FROM library_access_scopes
		WHERE subject='account' AND subject_id=? AND libraries IS NOT NULL`, account)
	if err != nil || row == nil {
		return nil, err
	}
	raw, err := jsjson.Parse(scanText(row, "libraries"))
	if err != nil {
		return nil, err
	}
	items, _ := raw.([]any)
	list := []string{}
	for _, item := range items {
		if name, ok := item.(string); ok {
			list = append(list, name)
		}
	}
	return list, nil
}

func seerrNewTargetProblem(s *api.Scope, instance string, people []media.Row, user media.Row, decision seerrUserDecision) (string, error) {
	id := scanText(user, "source_user_id")
	earlier, err := seerrEarlierProfile(s, instance, id)
	if err != nil {
		return "", err
	}
	if problem := seerrCreateBlocked(earlier, scanText(user, "kind"), scanText(user, "jellyfin_user_id")); problem != "" {
		return problem, nil
	}
	switch decision.kind {
	case "new-household":
		if !seerrLocalUsername.MatchString(decision.username) {
			return "Choose a Lantern username of 3–100 letters, digits or . _ @ -", nil
		}
		if name := jsstring.Trim(decision.name); name == "" || len(jsstring.Units(name)) > 80 {
			return "Give the new household a name.", nil
		}
		exists, err := present(s.QueryRow("SELECT 1 FROM accounts WHERE username=?", decision.username))
		if err != nil {
			return "", err
		}
		if exists {
			return "That Lantern username already exists. Choose another one.", nil
		}
		for _, other := range people {
			if scanText(other, "source_user_id") == id {
				continue
			}
			target, err := seerrDecisionOf(other)
			if err != nil {
				return "", err
			}
			if target.kind == "new-household" && jsunicode.UsernameKey(target.username) == decision.username {
				return "Two people would get the same Lantern username.", nil
			}
		}
		return "", nil
	default:
		account, err := seerrAccount(s, decision.account, true)
		if err != nil {
			return "", err
		}
		if account == nil {
			return "That household is not available.", nil
		}
		if name := jsstring.Trim(decision.name); name == "" || len(jsstring.Units(name)) > 40 {
			return "Give the new profile a name.", nil
		}
		if age := account["age_limit"].JS(); age != nil && decision.age != nil && api.Number(decision.age) > api.Number(age) {
			return "A profile cannot exceed the household age limit.", nil
		}
		profiles, err := seerrEnabledProfiles(s, decision.account)
		if err != nil {
			return "", err
		}
		for _, other := range people {
			if scanText(other, "source_user_id") == id {
				continue
			}
			target, err := seerrDecisionOf(other)
			if err != nil {
				return "", err
			}
			if target.kind == "new-profile" && target.account == decision.account {
				profiles++
			}
		}
		if profiles >= 12 {
			return "That household would have more than 12 enabled profiles.", nil
		}
		return "", nil
	}
}

func seerrDecisionProblem(s *api.Scope, scope seerrIdentityScope, users []media.Row, user media.Row, d seerrUserDecision) (string, error) {
	if d.kind == "skip" {
		return "", nil
	}
	if d.newTarget() {
		return seerrNewTargetProblem(s, scope.instance, users, user, d)
	}
	_, live, err := s.LiveProfile(d.profile)
	if err != nil {
		return "", err
	}
	if !live {
		return "This profile is not available.", nil
	}
	if problem, err := seerrIdentityProblem(s, scope, user, d.profile); problem != "" || err != nil {
		return problem, err
	}
	for _, other := range users {
		if scanText(other, "source_user_id") == scanText(user, "source_user_id") {
			continue
		}
		decision, err := seerrDecisionOf(other)
		if err != nil {
			return "", err
		}
		if decision.kind == "profile" && decision.profile == d.profile {
			return "Another Seerr person is already going to this profile.", nil
		}
	}
	return "", nil
}

func seerrPlannedProfile(s *api.Scope, d seerrUserDecision) (api.Profile, error) {
	profile := api.Profile{Name: jsstring.Trim(d.name), AccountName: jsstring.Trim(d.name), AgeLimit: d.age, IsManager: d.kind == "new-household", Avatar: "sage"}
	if d.kind != "new-profile" {
		return profile, nil
	}
	account, err := seerrAccount(s, d.account, false)
	if err != nil || account == nil {
		return profile, err
	}
	profile.AccountID = scanText(account, "id")
	profile.AccountName = account["name"].JS()
	if age := account["age_limit"].JS(); age != nil && (profile.AgeLimit == nil || api.Number(age) < api.Number(profile.AgeLimit)) {
		profile.AgeLimit = age
	}
	return profile, nil
}

func seerrTargetBasis(s *api.Scope, d seerrUserDecision) (string, error) {
	if d.kind == "new-household" {
		exists, err := present(s.QueryRow("SELECT 1 FROM accounts WHERE username=?", d.username))
		return seerrJSON([]any{d.kind, d.username, exists}), err
	}
	account, err := seerrAccount(s, d.account, false)
	if err != nil {
		return "", err
	}
	var fields any
	if account != nil {
		profiles, err := seerrEnabledProfiles(s, d.account)
		if err != nil {
			return "", err
		}
		libraries, err := seerrAccountLibraries(s, d.account)
		if err != nil {
			return "", err
		}
		var libraryScope any
		if libraries != nil {
			libraryScope = libraries
		}
		fields = []any{account["age_limit"].JS(), account["can_request"].JS(), account["can_record"].JS(), account["disabled"].JS(), profiles, libraryScope}
	}
	return seerrJSON([]any{d.kind, d.account, fields}), nil
}

func seerrProfileAccess(profile api.Profile) string {
	if profile.CanRequest {
		return "requests"
	}
	return "history-only"
}

func seerrTargetPreview(s *api.Scope, d seerrUserDecision, profile api.Profile) (any, error) {
	if d.kind == "skip" || (d.kind == "profile" && profile.ID == "") {
		return nil, nil
	}
	var username any
	if d.newTarget() {
		var err error
		profile, err = seerrPlannedProfile(s, d)
		if err != nil {
			return nil, err
		}
		if d.kind == "new-household" {
			username = d.username
		}
	}
	return seerrObject("kind", d.kind, "householdName", profile.AccountName, "profileName", profile.Name,
		"username", username, "ageLimit", profile.AgeLimit, "access", seerrProfileAccess(profile)), nil
}

func seerrProfileChoices(s *api.Scope, instance string) ([]any, error) {
	rows, err := scanAll(s, `SELECT p.id FROM profiles p JOIN accounts a ON a.id=p.account_id
		WHERE p.disabled=0 AND a.disabled=0 AND a.id<>'demo-household' ORDER BY a.name,p.name,p.id`)
	if err != nil {
		return nil, err
	}
	result := make([]any, 0, len(rows))
	for _, row := range rows {
		p, ok, err := s.LiveProfile(scanText(row, "id"))
		if err != nil {
			return nil, err
		}
		if !ok {
			continue
		}
		linked, err := firstRow(s, `SELECT external_id FROM external_identities
			WHERE source='seerr' AND server_id=? AND kind='user' AND native_id=?`, instance, p.ID)
		if err != nil {
			return nil, err
		}
		result = append(result, seerrObject("id", p.ID, "name", p.Name, "householdName", p.AccountName,
			"ageLimit", p.AgeLimit, "canRequest", p.CanRequest, "linkedSourceUserId", linked["external_id"].JS()))
	}
	return result, nil
}

func seerrHouseholdChoices(s *api.Scope) ([]any, error) {
	rows, err := scanAll(s, "SELECT * FROM accounts WHERE id<>'demo-household' AND disabled=0 ORDER BY name,rowid")
	if err != nil {
		return nil, err
	}
	result := make([]any, 0, len(rows))
	for _, row := range rows {
		id := scanText(row, "id")
		profiles, err := seerrEnabledProfiles(s, id)
		if err != nil {
			return nil, err
		}
		libraries, err := seerrAccountLibraries(s, id)
		if err != nil {
			return nil, err
		}
		result = append(result, seerrObject("accountId", id, "name", row["name"].JS(), "ageLimit", row["age_limit"].JS(),
			"canRequest", row["can_request"].Truthy(), "enabledProfiles", profiles, "librariesLimited", libraries != nil))
	}
	return result, nil
}

func seerrUserProposal(s *api.Scope, scope seerrIdentityScope, user seerrUserSource) (string, string, error) {
	profile, err := seerrEarlierProfile(s, scope.instance, user.ID)
	if err != nil || profile != "" {
		return "earlier-migration", profile, err
	}
	if user.Kind == "jellyfin" && user.JellyfinUserID != nil {
		profile, err := lookupSeerrPerson(s, "jellyfin", scope.jellyfin, *user.JellyfinUserID)
		if err != nil || profile != "" {
			return "jellyfin-link", profile, err
		}
	}
	return "", "", nil
}
