package routes

import (
	"encoding/json"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/media"
)

const organisationCollectionsPerProfile = 100
const organisationTitlesPerCollection = 500

var organisationOutcomeText = map[string]string{
	"create": "Will be created", "update": "New entries will be added", "unchanged": "Already in Lantern; nothing new", "skip": "Not moved",
	"no-target": "Choose who receives it first", "profile-unavailable": "The chosen profile is disabled or unavailable",
	"unsupported-media": "Music, photo and book lists are not moved", "too-large-in-jellyfin": "Too large to read in one move; nothing is moved",
	"too-large-for-lantern": "Larger than Lantern allows; nothing is moved, nothing is cut", "profile-limit": "The profile has no room for another one",
	"name-taken": "Lantern already has collections with this name and its Jellyfin variant", "nothing-to-attach": "Nothing to add for this profile",
	"changed-while-reading": "Changed in Jellyfin while it was being read; start again",
	"removed-in-lantern":    "Removed in Lantern after an earlier move; not recreated", "archived-in-lantern": "Archived in Lantern; left as it is",
}

type organisationTarget struct {
	profile, account, name, household string
	age                               *int64
	allowed                           []string
}
type organisationPersonTarget struct {
	target         *organisationTarget
	problem, bound string
}
type organisationEntryTarget struct {
	TitleID   string  `json:"titleId"`
	EpisodeID *string `json:"episodeId"`
}
type organisationMember struct {
	organisationSourceMember
	outcome string
	native  *organisationEntryTarget
}
type organisationCounts struct {
	Total   int `json:"total"`
	Attach  int `json:"attach"`
	Kept    int `json:"kept"`
	Refused int `json:"refused"`
	Hidden  int `json:"hidden"`
	Removed int `json:"removedInLantern"`
}

type organisationEvaluated struct {
	row, group, person  media.Row
	decision, outcome   string
	name, link, profile *string
	shared              bool
	members             []organisationMember
	counts              organisationCounts
}
type organisationEvaluation struct {
	people, groups []media.Row
	targets        map[string]organisationPersonTarget
	plans          []organisationEvaluated
}

type organisationReviewedEntry struct {
	Key    string                  `json:"key"`
	Source string                  `json:"sourceId"`
	Native organisationEntryTarget `json:"native"`
}
type organisationReviewed struct {
	Outcome   string                      `json:"outcome"`
	Name      *string                     `json:"nativeName"`
	Link      *string                     `json:"linkNativeId"`
	Profile   *string                     `json:"targetProfileId"`
	Attach    []organisationReviewedEntry `json:"attach"`
	Represent []organisationReviewedEntry `json:"represent"`
}

func (p organisationEvaluated) reviewed() organisationReviewed {
	out := organisationReviewed{p.outcome, p.name, p.link, p.profile, []organisationReviewedEntry{}, []organisationReviewedEntry{}}
	for _, m := range p.members {
		switch m.outcome {
		case "attach":
			out.Attach = append(out.Attach, organisationReviewedEntry{m.Key, m.ID, *m.native})
		case "already-in-lantern":
			out.Represent = append(out.Represent, organisationReviewedEntry{m.Key, m.ID, *m.native})
		}
	}
	return out
}

func storedOrganisationReview(row media.Row) (*organisationReviewed, error) {
	text, exists := row["reviewed"].Text()
	if !exists {
		return nil, nil
	}
	var out organisationReviewed
	if err := json.Unmarshal([]byte(text), &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func organisationTargetOf(q recordingQueries, profile string) (*organisationTarget, error) {
	row, err := migrationLocalProfile(q, profile)
	if err != nil || row == nil {
		return nil, err
	}
	account := scanText(row, "account_id")
	if row["disabled"].Truthy() || row["account_disabled"].Truthy() || account == api.DemoHousehold {
		return nil, nil
	}
	scopes, err := scanRows(q, `SELECT libraries FROM library_access_scopes WHERE libraries IS NOT NULL AND
		((subject='profile' AND subject_id=?) OR (subject='account' AND subject_id=?))`, profile, account)
	if err != nil {
		return nil, err
	}
	var allowed []string
	for i, scope := range scopes {
		libraries, err := migrationStrings(scanText(scope, "libraries"))
		if err != nil {
			return nil, err
		}
		if i == 0 {
			allowed = libraries
		} else {
			allowed = slices.DeleteFunc(allowed, func(id string) bool { return !slices.Contains(libraries, id) })
		}
	}
	if allowed != nil {
		slices.Sort(allowed)
		allowed = slices.Compact(allowed)
	}
	return &organisationTarget{profile: profile, account: account, name: scanText(row, "name"), household: scanText(row, "account_name"), age: migrationEffectiveAge(row), allowed: allowed}, nil
}

func organisationBoundUser(q recordingQueries, server, profile string) (string, error) {
	row, err := migrationFirstRow(q, `SELECT external_id FROM external_identities WHERE source='jellyfin' AND server_id=? AND kind='user' AND native_id=?`, server, profile)
	return scanText(row, "external_id"), err
}

func organisationPersonTargets(q recordingQueries, server string, people []media.Row) (map[string]organisationPersonTarget, error) {
	out := map[string]organisationPersonTarget{}
	claimed := map[string]bool{}
	for _, person := range people {
		user := scanText(person, "source_user_id")
		bound, err := migrationExternalTarget(q, server, "user", user)
		if err != nil {
			return nil, err
		}
		target := organisationPersonTarget{bound: bound}
		decision, err := jsjson.Parse(scanText(person, "decision"))
		if err != nil {
			return nil, err
		}
		profile := ""
		switch migrationObjectText(decision, "kind") {
		case "binding":
			profile = bound
		case "profile":
			profile = migrationObjectText(decision, "profileId")
		}
		if profile != "" {
			live, err := organisationTargetOf(q, profile)
			if err != nil {
				return nil, err
			}
			other, err := organisationBoundUser(q, server, profile)
			if err != nil {
				return nil, err
			}
			switch {
			case live == nil:
				target.problem = "This profile is disabled or no longer available."
			case other != "" && other != user:
				target.problem = "This profile belongs to another Jellyfin person."
			case claimed[profile]:
				target.problem = "Another Jellyfin person already moves into this profile."
			default:
				claimed[profile] = true
				target.target = live
			}
		}
		out[user] = target
	}
	return out, nil
}

func organisationVisible(q recordingQueries, p *organisationTarget, entry organisationEntryTarget, playlist bool) (bool, error) {
	title, err := migrationFirstRow(q, "SELECT kind,age_rating FROM titles WHERE id=?", entry.TitleID)
	if err != nil || title == nil {
		return false, err
	}
	if p.age != nil && (title["age_rating"].IsNull() || api.Number(title["age_rating"].JS()) > float64(*p.age)) {
		return false, nil
	}
	if playlist {
		if entry.EpisodeID == nil {
			if scanText(title, "kind") != "movie" {
				return false, nil
			}
		} else {
			if scanText(title, "kind") != "series" {
				return false, nil
			}
			exists, err := sourceRowExists(q, "SELECT 1 FROM episodes WHERE id=? AND title_id=?", *entry.EpisodeID, entry.TitleID)
			if err != nil || !exists {
				return false, err
			}
		}
	}
	merged, err := sourceRowExists(q, "SELECT 1 FROM title_redirects WHERE old_id=?", entry.TitleID)
	if err != nil || merged {
		return false, err
	}
	if p.allowed == nil {
		return true, nil
	}
	allowed, err := migrationJSON(p.allowed)
	if err != nil {
		return false, err
	}
	for _, filter := range []struct{ column, id string }{{"title_id", entry.TitleID}, {"episode_id", organisationText(entry.EpisodeID)}} {
		if filter.id == "" {
			continue
		}
		visible, err := sourceRowExists(q, "SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM files WHERE "+filter.column+"=?) OR "+
			"EXISTS (SELECT 1 FROM files WHERE "+filter.column+"=? AND library_id IN (SELECT value FROM json_each(?)))", filter.id, filter.id, allowed)
		if err != nil || !visible {
			return false, err
		}
	}
	return true, nil
}

func organisationText(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}
func organisationNative(q recordingQueries, server string, m organisationSourceMember) (string, *organisationEntryTarget, error) {
	kind := migrationKind(m.Type)
	if kind == "" {
		return "unsupported-kind", nil, nil
	}
	id, err := migrationExternalTarget(q, server, kind, m.ID)
	if err != nil {
		return "", nil, err
	}
	if id == "" {
		return "unproven", nil, nil
	}
	if kind == "episode" {
		row, err := migrationFirstRow(q, "SELECT title_id FROM episodes WHERE id=?", id)
		if err != nil {
			return "", nil, err
		}
		if row == nil {
			return "unproven", nil, nil
		}
		return "", &organisationEntryTarget{scanText(row, "title_id"), &id}, nil
	}
	found, err := sourceRowExists(q, "SELECT 1 FROM titles WHERE id=? AND kind=?", id, kind)
	if err != nil {
		return "", nil, err
	}
	if !found {
		return "unproven", nil, nil
	}
	return "", &organisationEntryTarget{TitleID: id}, nil
}

type organisationLink struct {
	id, state string
	name      *string
}

func organisationLinkOf(q recordingQueries, server, kind, source, profile string) (*organisationLink, error) {
	row, err := migrationFirstRow(q, "SELECT native_id FROM jellyfin_organisation_links WHERE server_id=? AND kind=? AND source_id=? AND profile_id=?", server, kind, source, profile)
	if err != nil || row == nil {
		return nil, err
	}
	id := scanText(row, "native_id")
	lookup := "SELECT name FROM playlists WHERE id=? AND profile_id=?"
	if kind == "collection" {
		lookup = "SELECT name,archived_at FROM collections WHERE id=? AND profile_id=?"
	}
	current, err := migrationFirstRow(q, lookup, id, profile)
	if err != nil {
		return nil, err
	}
	out := &organisationLink{id: id, state: "present"}
	if current == nil {
		out.state = "missing"
		return out, nil
	}
	name := scanText(current, "name")
	out.name = &name
	if !current["archived_at"].IsNull() {
		out.state = "archived"
	}
	return out, nil
}

func organisationHasEntry(q recordingQueries, kind, id, entry string) (bool, error) {
	if kind == "collection" {
		return sourceRowExists(q, "SELECT 1 FROM collection_titles WHERE collection_id=? AND title_id=?", id, entry)
	}
	return sourceRowExists(q, "SELECT 1 FROM playlist_entries WHERE id=? AND playlist_id=?", entry, id)
}
func organisationCount(q recordingQueries, query string, args ...any) (int, error) {
	var n int
	err := q.QueryRow(query, args...).Scan(&n)
	return n, err
}

func organisationGroupSize(q recordingQueries, kind, id string) (int, int, error) {
	if kind == "collection" {
		n, e := organisationCount(q, "SELECT COUNT(*) FROM collection_titles WHERE collection_id=?", id)
		return n, organisationTitlesPerCollection, e
	}
	n, e := organisationCount(q, "SELECT COUNT(*) FROM playlist_entries WHERE playlist_id=?", id)
	return n, entriesPerPlaylist, e
}
func organisationOwnedGroups(q recordingQueries, kind, profile string) (int, int, error) {
	if kind == "collection" {
		n, e := organisationCount(q, "SELECT COUNT(*) FROM collections WHERE profile_id=?", profile)
		return n, organisationCollectionsPerProfile, e
	}
	n, e := organisationCount(q, "SELECT COUNT(*) FROM playlists WHERE profile_id=?", profile)
	return n, playlistsPerProfile, e
}

func organisationGroupName(name string) string {
	name = metadataText(jsstring.Trim(name), 100)
	if name != "" {
		return name
	}
	return "Untitled"
}
func organisationCollectionName(q recordingQueries, profile, name string, reserved map[string]bool) (*string, error) {
	base := organisationGroupName(name)
	alt := metadataText(base, 100-len(" (Jellyfin)")) + " (Jellyfin)"
	for _, candidate := range []string{base, alt} {
		if reserved[profile+":"+jsunicode.ToLower(candidate)] {
			continue
		}
		taken, err := sourceRowExists(q, "SELECT 1 FROM collections WHERE profile_id=? AND name=? COLLATE NOCASE AND archived_at IS NULL", profile, candidate)
		if err != nil {
			return nil, err
		}
		if !taken {
			return &candidate, nil
		}
	}
	return nil, nil
}

func evaluateOrganisation(q recordingQueries, run media.Row) (organisationEvaluation, error) {
	var out organisationEvaluation
	id, server := scanText(run, "id"), scanText(run, "server_id")
	var err error
	out.people, err = scanRows(q, "SELECT * FROM jellyfin_organisation_people WHERE run_id=? ORDER BY name,source_user_id", id)
	if err != nil {
		return out, err
	}
	out.targets, err = organisationPersonTargets(q, server, out.people)
	if err != nil {
		return out, err
	}
	out.groups, err = scanRows(q, "SELECT * FROM jellyfin_organisation_groups WHERE run_id=? ORDER BY kind,name,source_id", id)
	if err != nil {
		return out, err
	}
	access, err := scanRows(q, "SELECT * FROM jellyfin_organisation_access WHERE run_id=? ORDER BY source_id,source_user_id", id)
	if err != nil {
		return out, err
	}
	people := map[string]media.Row{}
	groups := map[string][]media.Row{}
	for _, p := range out.people {
		people[scanText(p, "source_user_id")] = p
	}
	for _, row := range access {
		key := scanText(row, "source_id")
		groups[key] = append(groups[key], row)
	}
	reserved := map[string]bool{}
	created := map[string]int{}
	for _, group := range out.groups {
		groupID := scanText(group, "source_id")
		batch := groups[groupID]
		slices.SortStableFunc(batch, func(a, b media.Row) int {
			left, right := scanText(a, "source_user_id"), scanText(b, "source_user_id")
			i := slices.Compare(jsstring.Units(scanText(people[left], "name")), jsstring.Units(scanText(people[right], "name")))
			if i != 0 {
				return i
			}
			return strings.Compare(left, right)
		})
		for _, row := range batch {
			user := scanText(row, "source_user_id")
			plan, err := evaluateOrganisationPlan(q, server, group, row, people[user], out.targets[user], len(batch), reserved, created)
			if err != nil {
				return out, err
			}
			out.plans = append(out.plans, plan)
		}
	}
	return out, nil
}

func evaluateOrganisationPlan(q recordingQueries, server string, group, row, person media.Row, resolved organisationPersonTarget, audience int, reserved map[string]bool, created map[string]int) (organisationEvaluated, error) {
	kind, source := scanText(group, "kind"), scanText(group, "source_id")
	choice := scanText(row, "decision")
	if choice == "" {
		choice = "skip"
		if kind == "collection" || audience == 1 {
			choice = "import"
		}
	}
	out := organisationEvaluated{row: row, group: group, person: person, decision: choice, shared: audience > 1, members: []organisationMember{}}
	p := resolved.target
	if p != nil {
		out.profile = &p.profile
	}
	state := scanText(row, "state")
	if state == "too-large" {
		out.outcome = "too-large-in-jellyfin"
		return out, nil
	}
	if state != "read" {
		out.outcome = "changed-while-reading"
		return out, nil
	}
	var snapshot []organisationSourceMember
	if err := json.Unmarshal([]byte(scanText(row, "members")), &snapshot); err != nil {
		return out, err
	}
	if kind == "playlist" && slices.Contains([]string{"Audio", "Photo", "Book"}, scanText(group, "media_type")) {
		out.outcome = "unsupported-media"
		for _, m := range snapshot {
			out.members = append(out.members, organisationMember{m, "unsupported-kind", nil})
		}
		out.counts.Total, out.counts.Refused = len(snapshot), len(snapshot)
		return out, nil
	}
	if p == nil {
		out.outcome = "no-target"
		if resolved.problem != "" {
			out.outcome = "profile-unavailable"
		}
		return out, nil
	}
	link, err := organisationLinkOf(q, server, kind, source, p.profile)
	if err != nil {
		return out, err
	}
	if link != nil {
		out.link = &link.id
		if row["decision"].IsNull() {
			out.decision = "import"
		}
	}
	provenance, err := scanRows(q, `SELECT entry_key,native_entry FROM jellyfin_organisation_entries WHERE server_id=? AND kind=? AND source_id=? AND profile_id=?`,
		server, kind, source, p.profile)
	if err != nil {
		return out, err
	}
	known := map[string]string{}
	for _, row := range provenance {
		known[scanText(row, "entry_key")] = scanText(row, "native_entry")
	}
	seen := map[string]bool{}
	for _, member := range snapshot {
		m, err := organisationEvaluateMember(q, server, kind, p, link, known, seen, member)
		if err != nil {
			return out, err
		}
		out.counts.Total++
		switch m.outcome {
		case "attach":
			out.counts.Attach++
		case "kept", "already-in-lantern":
			out.counts.Kept++
		case "hidden-for-profile":
			out.counts.Hidden++
		case "removed-in-lantern":
			out.counts.Removed++
		default:
			out.counts.Refused++
		}
		out.members = append(out.members, m)
	}
	if link != nil {
		out.name = link.name
		switch link.state {
		case "missing":
			out.outcome = "removed-in-lantern"
			return out, nil
		case "archived":
			out.outcome = "archived-in-lantern"
			return out, nil
		}
	}
	if out.decision == "skip" {
		out.outcome = "skip"
		return out, nil
	}
	if link != nil {
		count, cap, err := organisationGroupSize(q, kind, link.id)
		if err != nil {
			return out, err
		}
		out.outcome = "update"
		if out.counts.Attach == 0 {
			out.outcome = "unchanged"
		} else if count+out.counts.Attach > cap {
			out.outcome = "too-large-for-lantern"
		}
		return out, nil
	}
	if out.counts.Attach == 0 {
		out.outcome = "nothing-to-attach"
		return out, nil
	}
	cap := entriesPerPlaylist
	if kind == "collection" {
		cap = organisationTitlesPerCollection
	}
	if out.counts.Attach > cap {
		out.outcome = "too-large-for-lantern"
		return out, nil
	}
	current, limit, err := organisationOwnedGroups(q, kind, p.profile)
	if err != nil {
		return out, err
	}
	slot := kind + ":" + p.profile
	if current+created[slot] >= limit {
		out.outcome = "profile-limit"
		return out, nil
	}
	if kind == "collection" {
		out.name, err = organisationCollectionName(q, p.profile, scanText(group, "name"), reserved)
		if err != nil {
			return out, err
		}
		if out.name == nil {
			out.outcome = "name-taken"
			return out, nil
		}
		reserved[p.profile+":"+jsunicode.ToLower(*out.name)] = true
	} else {
		out.name = migrationPtr(organisationGroupName(scanText(group, "name")))
	}
	created[slot]++
	out.outcome = "create"
	return out, nil
}

func organisationEvaluateMember(q recordingQueries, server, kind string, p *organisationTarget, link *organisationLink, known map[string]string, seen map[string]bool, m organisationSourceMember) (organisationMember, error) {
	out := organisationMember{organisationSourceMember: m}
	if previous, found := known[m.Key]; found {
		out.outcome = "removed-in-lantern"
		if link != nil && link.state == "present" {
			exists, err := organisationHasEntry(q, kind, link.id, previous)
			if err != nil {
				return out, err
			}
			if exists {
				out.outcome = "kept"
			}
		}
		return out, nil
	}
	if kind == "collection" {
		switch m.Type {
		case "Episode":
			out.outcome = "episode-in-collection"
			return out, nil
		case "Season":
			out.outcome = "season-in-collection"
			return out, nil
		}
	}
	state, native, err := organisationNative(q, server, m)
	if err != nil {
		return out, err
	}
	if native == nil {
		out.outcome = state
		return out, nil
	}
	if kind == "collection" {
		if seen[native.TitleID] {
			out.outcome = "repeated-in-collection"
			return out, nil
		}
		seen[native.TitleID] = true
	}
	out.native = native
	visible, err := organisationVisible(q, p, *native, kind == "playlist")
	if err != nil {
		return out, err
	}
	if !visible {
		out.outcome = "hidden-for-profile"
		return out, nil
	}
	if kind == "collection" && link != nil && link.state == "present" {
		found, err := organisationHasEntry(q, kind, link.id, native.TitleID)
		if err != nil {
			return out, err
		}
		if found {
			out.outcome = "already-in-lantern"
			return out, nil
		}
	}
	out.outcome = "attach"
	return out, nil
}

func organisationPlanDigest(run media.Row, v organisationEvaluation) (string, error) {
	people := make([][]any, 0, len(v.people))
	for _, person := range v.people {
		id := scanText(person, "source_user_id")
		t := v.targets[id]
		var profile, age, allowed any
		if x := t.target; x != nil {
			profile, age = x.profile, x.age
			if x.allowed != nil {
				allowed = x.allowed
			}
		}
		people = append(people, []any{id, person["decision"].JS(), profile, age, allowed, migrationPtr(t.problem)})
	}
	plans := make([][]any, 0, len(v.plans))
	for _, plan := range v.plans {
		members := make([][]any, 0, len(plan.members))
		for _, m := range plan.members {
			var title, episode any
			if m.native != nil {
				title, episode = m.native.TitleID, m.native.EpisodeID
			}
			members = append(members, []any{m.Key, m.outcome, title, episode})
		}
		plans = append(plans, []any{plan.group["source_id"].JS(), plan.row["source_user_id"].JS(), plan.row["members_digest"].JS(),
			plan.decision, plan.outcome, plan.name, plan.link, members})
	}
	return metadataDigest(migrationObject("run", []any{run["id"].JS(), run["server_id"].JS(), run["config_revision"].JS()}, "people", people, "plans", plans))
}
