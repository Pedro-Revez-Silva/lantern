package routes

import (
	"math"
	"slices"

	"lantern/internal/api"
	"lantern/internal/catalogue"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

type watchPlannedItem struct {
	user, kind, outcome string
	id                  int
	withdrawal          bool
	title               any
	profile             string
}

type watchCatalogue struct {
	identities map[string][]string
	alternates watchAlternates
}

func (h *seerrRoutes) watchCatalogue(s *api.Scope, move media.Row) (watchCatalogue, error) {
	model, err := catalogue.NewModel(s, h.source.env.Media)
	if err != nil {
		return watchCatalogue{}, err
	}
	index, err := model.ExactProviderIdentities()
	if err != nil || !creatingWatchTitle(move) {
		return watchCatalogue{identities: index}, err
	}
	alternates, err := watchAlternateIndex(s, move)
	return watchCatalogue{identities: index, alternates: alternates}, err
}

func watchResolved(s *api.Scope, ids []string) ([]string, error) {
	var resolved []string
	for _, id := range ids {
		current, err := watchCurrentTitle(s, id)
		if err != nil {
			return nil, err
		}
		if !slices.Contains(resolved, current) {
			resolved = append(resolved, current)
		}
	}
	return resolved, nil
}

func watchItemOwnership(s *api.Scope, move media.Row, item watchPlannedItem) (media.Row, error) {
	return firstRow(s, `SELECT * FROM seerr_watch_later_ownership
		WHERE instance_id=? AND source_user_id=? AND kind=? AND tmdb_id=? AND profile_id=?`,
		move["instance_id"].JS(), item.user, item.kind, item.id, item.profile)
}

func watchItemOutcome(s *api.Scope, move media.Row, profile api.Profile, item watchPlannedItem, cat watchCatalogue) (watchPlannedItem, error) {
	item.profile = profile.ID
	ids, err := watchResolved(s, cat.identities[watchItemKey(item.kind, item.id)])
	if err != nil {
		return item, err
	}
	item.outcome = "title-conflict"
	if len(ids) == 0 {
		item.outcome = "title-not-in-lantern"
		if creatingWatchTitle(move) {
			return watchCreationOutcome(s, move, profile, item, cat.alternates)
		}
		return item, nil
	}
	if len(ids) > 1 {
		return item, nil
	}
	id := ids[0]
	title, err := firstRow(s, "SELECT kind,age_rating FROM titles WHERE id=?", id)
	if err != nil || title == nil || scanText(title, "kind") != item.kind {
		return item, err
	}
	item.title = id
	profileScope := s.As(profile)
	if !profileScope.AgeAllows(title["age_rating"]) {
		item.outcome = "not-classified-for-profile"
		return item, nil
	}
	hidden, err := profileScope.HiddenTitles([]any{id})
	if err != nil {
		return item, err
	}
	if hidden[id] {
		item.outcome = "outside-profile-libraries"
		return item, nil
	}
	owner, err := watchItemOwnership(s, move, item)
	if err != nil {
		return item, err
	}
	state := scanText(owner, "state")
	if state == "released" {
		item.outcome = "native-choice-kept"
		return item, nil
	}
	after := 0
	if state == "owned" {
		after = scanInt(owner, "claim_seq")
	}
	changed, err := nativeWatchLaterChanged(s, profile.ID, id, after)
	if err != nil {
		return item, err
	}
	if changed {
		item.outcome = "native-choice-kept"
		return item, nil
	}
	onList, err := saved(profileScope, id)
	switch {
	case onList && state == "owned":
		item.outcome = "kept"
	case onList:
		item.outcome = "already-on-watch-later"
	default:
		item.outcome = "add"
	}
	return item, err
}

func watchWithdrawal(s *api.Scope, owner media.Row, certain bool, item watchPlannedItem) (watchPlannedItem, error) {
	id, err := watchCurrentTitle(s, scanText(owner, "title_id"))
	if err != nil {
		return item, err
	}
	item.title, item.outcome = id, "source-incomplete"
	if !certain {
		return item, nil
	}
	changed, err := nativeWatchLaterChanged(s, item.profile, id, 0)
	if err != nil {
		return item, err
	}
	if changed {
		item.outcome = "native-choice-kept"
		return item, nil
	}
	aliases, err := watchLaterAliases(s, id)
	if err != nil {
		return item, err
	}
	merged := len(aliases) > 1
	if basis := owner["claim_basis"].JS(); basis != nil {
		parsed, err := api.ParseColumn(basis)
		if err != nil {
			return item, err
		}
		claimed, ok := parsed.([]any)
		if !ok {
			return item, api.ErrUnproven
		}
		merged = !slices.Contains(claimed, any(id)) || slices.ContainsFunc(aliases, func(alias any) bool {
			return !slices.Contains(claimed, alias)
		})
	}
	item.outcome = "withdraw"
	if merged {
		item.outcome = "consolidated-kept"
	}
	return item, nil
}

func watchPlanPerson(s *api.Scope, move, person media.Row, cat watchCatalogue) ([]watchPlannedItem, error) {
	items, err := scanAll(s, `SELECT * FROM seerr_watchlist_items
		WHERE move_id=? AND source_user_id=? AND withdrawal=0 ORDER BY position`, move["id"].JS(), person["source_user_id"].JS())
	if err != nil {
		return nil, err
	}
	var profile api.Profile
	var live bool
	if scanText(person, "state") == "read" {
		profile, live, err = watchPersonProfile(s, move, person)
		if err != nil {
			return nil, err
		}
	}
	plan := make([]watchPlannedItem, 0, len(items))
	seen := map[string]bool{}
	user := scanText(person, "source_user_id")
	for _, row := range items {
		item := watchPlannedItem{user: user, kind: scanText(row, "kind"), id: scanInt(row, "tmdb_id"), outcome: "person-refused"}
		if live {
			item, err = watchItemOutcome(s, move, profile, item, cat)
			if err != nil {
				return nil, err
			}
			seen[watchItemKey(item.kind, item.id)] = true
		}
		plan = append(plan, item)
	}
	if !live {
		return plan, nil
	}
	owners, err := watchOwned(s, move, person)
	if err != nil {
		return nil, err
	}
	certain := scanInt(person, "verified") == 1 && scanInt(person, "unreadable_items") == 0 && scanInt(person, "duplicate_items") == 0
	for _, owner := range owners {
		item := watchPlannedItem{user: user, kind: scanText(owner, "kind"), id: scanInt(owner, "tmdb_id"), profile: profile.ID, withdrawal: true}
		if seen[watchItemKey(item.kind, item.id)] {
			continue
		}
		item, err = watchWithdrawal(s, owner, certain, item)
		if err != nil {
			return nil, err
		}
		plan = append(plan, item)
	}
	return plan, nil
}

func (h *seerrRoutes) watchPlan(s *api.Scope, move media.Row, people []media.Row) ([]watchPlannedItem, error) {
	var plan []watchPlannedItem
	if len(people) == 0 {
		return plan, nil
	}
	cat, err := h.watchCatalogue(s, move)
	if err != nil {
		return nil, err
	}
	for _, person := range people {
		items, err := watchPlanPerson(s, move, person, cat)
		if err != nil {
			return nil, err
		}
		plan = append(plan, items...)
	}
	return plan, nil
}

func watchPersonFacts(s *api.Scope, move, person media.Row) (any, error) {
	profile, live, err := watchPersonProfile(s, move, person)
	if err != nil || !live {
		return nil, err
	}
	present, err := tablePresent(s, "library_access_scopes")
	if err != nil {
		return nil, err
	}
	scope := []any{}
	if present {
		rows, err := scanAll(s, `SELECT subject,libraries FROM library_access_scopes
			WHERE (subject='profile' AND subject_id=?) OR (subject='account' AND subject_id=?) ORDER BY subject`,
			profile.ID, profile.AccountID)
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			scope = append(scope, []any{row["subject"].JS(), row["libraries"].JS()})
		}
	}
	return []any{profile.AccountID, profile.AgeLimit, profile.CanRequest, seerrJSON(scope)}, nil
}

func watchReviewDigest(s *api.Scope, move media.Row, config arrSeerrConfig, people []media.Row, plan []watchPlannedItem) (string, error) {
	facts := make([]any, 0, len(people))
	for _, p := range people {
		personFacts, err := watchPersonFacts(s, move, p)
		if err != nil {
			return "", err
		}
		facts = append(facts, []any{p["source_user_id"].JS(), p["profile_id"].JS(), p["state"].JS(), p["from_plex"].JS(),
			p["total"].JS(), p["unreadable_items"].JS(), p["duplicate_items"].JS(), personFacts})
	}
	items := make([]any, 0, len(plan))
	for _, i := range plan {
		items = append(items, []any{i.user, i.kind, i.id, i.withdrawal, i.outcome, i.title})
	}
	fields := []any{"seerr-watchlist-1", config.revision, move["instance_id"].JS(), move["id"].JS(), facts, items}
	if creatingWatchTitle(move) {
		rows, err := watchTitles(s, move)
		if err != nil {
			return "", err
		}
		descriptors := make([]any, 0, len(rows))
		for _, row := range rows {
			var revision any
			if scanText(row, "state") == "source-error" {
				revision = row["revision"].JS()
			}
			descriptors = append(descriptors, []any{row["kind"].JS(), row["tmdb_id"].JS(), row["state"].JS(), row["fingerprint"].JS(), row["tvdb_id"].JS(), revision})
		}
		fields = append(fields, []any{"titles", move["country"].JS(), descriptors})
	}
	return arrHash(fields), nil
}

func (h *seerrRoutes) watchViewItems(s *api.Scope, move media.Row, people []media.Row) ([]watchPlannedItem, error) {
	switch scanText(move, "state") {
	case "review", "reading":
		return h.watchPlan(s, move, people)
	}
	rows, err := scanAll(s, `SELECT * FROM seerr_watchlist_items
		WHERE move_id=? ORDER BY source_user_id,withdrawal,position,kind,tmdb_id`, move["id"].JS())
	if err != nil {
		return nil, err
	}
	items := make([]watchPlannedItem, 0, len(rows))
	for _, row := range rows {
		outcome := row["outcome"].JS()
		if outcome == nil {
			outcome = row["reviewed_outcome"].JS()
		}
		if outcome == nil {
			outcome = "not-applied"
		}
		items = append(items, watchPlannedItem{
			user: scanText(row, "source_user_id"), kind: scanText(row, "kind"), id: scanInt(row, "tmdb_id"),
			withdrawal: row["withdrawal"].Truthy(), outcome: api.JSString(outcome), title: row["reviewed_title_id"].JS(),
		})
	}
	return items, nil
}

var watchRefusedPeople = []string{"unreadable", "too-large", "missing-in-seerr", "profile-unavailable"}
var watchGaps = []string{"source-incomplete", "consolidated-kept", "not-classified-for-profile",
	"outside-profile-libraries", "title-not-in-lantern", "title-conflict", "person-refused",
	"changed-in-lantern", "not-applied", "title-missing-in-seerr", "title-unreadable", "title-adult",
	"title-identity-conflict", "title-over-limit", "title-source-error"}

func watchRecent(move media.Row) *jsjson.Object {
	return seerrObject("id", move["id"].JS(), "state", move["state"].JS(), "serverName", move["server_name"].JS(),
		"createdAt", move["created_at"].JS(), "completedAt", move["completed_at"].JS())
}

func watchCounts(counts map[string]int) *jsjson.Object {
	keys := make([]string, 0, len(counts))
	for k := range counts {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	result := jsjson.NewObject()
	for _, key := range keys {
		result.Set(key, counts[key])
	}
	return result
}

func (h *seerrRoutes) watchView(s *api.Scope, move media.Row) (*jsjson.Object, error) {
	people, err := watchPeople(s, move)
	if err != nil {
		return nil, err
	}
	items, err := h.watchViewItems(s, move, people)
	if err != nil {
		return nil, err
	}
	counts := map[string]int{}
	personCounts := map[string]map[string]int{}
	for _, item := range items {
		counts[item.outcome]++
		if personCounts[item.user] == nil {
			personCounts[item.user] = map[string]int{}
		}
		personCounts[item.user][item.outcome]++
	}
	views := make([]any, 0, len(people))
	state := scanText(move, "state")
	complete, done := state == "completed", 0
	for _, p := range people {
		user := scanText(p, "source_user_id")
		name, err := watchSourceName(s, scanText(move, "instance_id"), user)
		if err != nil {
			return nil, err
		}
		profile, household, err := watchPersonNames(s, p)
		if err != nil {
			return nil, err
		}
		personState, unreadable := scanText(p, "state"), scanInt(p, "unreadable_items")
		if personState != "pending" {
			done++
		}
		complete = complete && !slices.Contains(watchRefusedPeople, personState) && unreadable == 0
		views = append(views, seerrObject("sourceUserId", user, "sourceName", name,
			"profileId", p["profile_id"].JS(), "profileName", profile, "householdName", household,
			"state", personState, "fromPlex", p["from_plex"].Truthy(), "total", p["total"].JS(),
			"unreadableItems", unreadable, "duplicateItems", p["duplicate_items"].JS(), "counts", watchCounts(personCounts[user])))
	}
	var digest any = move["reviewed_digest"].JS()
	if state == "review" {
		if config, err := h.readyWatch(); err == nil && config.revision == scanText(move, "config_revision") {
			digest, err = watchReviewDigest(s, move, config, people, items)
			if err != nil {
				return nil, err
			}
		}
	}
	complete = complete && !slices.ContainsFunc(watchGaps, func(gap string) bool { return counts[gap] > 0 })
	view := seerrObject("id", move["id"].JS(), "state", state, "step", move["step"].JS(),
		"serverName", move["server_name"].JS(), "problem", move["problem"].JS(), "createdAt", move["created_at"].JS(),
		"updatedAt", move["updated_at"].JS(), "completedAt", move["completed_at"].JS(), "digest", digest,
		"confirmed", move["reviewed_digest"].Truthy(), "people", views, "counts", watchCounts(counts),
		"completeReplacement", complete, "progress", seerrObject("done", done, "total", len(people)))
	if creatingWatchTitle(move) {
		titles, err := watchTitlesView(s, move, items)
		if err != nil {
			return nil, err
		}
		view.Set("createTitles", true)
		view.Set("country", move["country"].JS())
		view.Set("titles", titles)
	}
	return view, nil
}

func watchSourceName(s *api.Scope, instance, user string) (string, error) {
	fallback := "Seerr person " + user
	exists, err := tablePresent(s, "seerr_migration_users")
	if err != nil || !exists {
		return fallback, err
	}
	row, err := firstRow(s, `SELECT u.name FROM seerr_migration_users u JOIN seerr_migrations m ON m.id=u.migration_id
		WHERE m.instance_id=? AND u.source_user_id=? ORDER BY m.created_at DESC LIMIT 1`, instance, user)
	if row["name"].JS() != nil {
		return scanText(row, "name"), err
	}
	return fallback, err
}

func watchPersonNames(s *api.Scope, person media.Row) (any, any, error) {
	p, live, err := s.LiveProfile(scanText(person, "profile_id"))
	if !live || err != nil {
		return "", "", err
	}
	return p.Name, p.AccountName, nil
}

func (h *seerrRoutes) watchStatus(r *api.Request) (api.Response, error) {
	reply := seerrObject("active", nil, "recent", []any{})
	err := r.Read(func(s *api.Scope) error {
		if err := metadataAdministrator(s); err != nil {
			return err
		}
		active, err := firstRow(s, "SELECT * FROM seerr_watchlist_moves WHERE active=1")
		if err != nil {
			return err
		}
		if active != nil {
			view, err := h.watchView(s, active)
			if err != nil {
				return err
			}
			reply.Set("active", view)
		}
		rows, err := scanAll(s, "SELECT * FROM seerr_watchlist_moves ORDER BY created_at DESC,rowid DESC LIMIT 10")
		if err != nil {
			return err
		}
		recent := make([]any, 0, len(rows))
		for _, row := range rows {
			recent = append(recent, watchRecent(row))
		}
		reply.Set("recent", recent)
		return nil
	})
	return seerrResponse(200, reply), err
}

func (h *seerrRoutes) readWatchView(r *api.Request, id string) (*jsjson.Object, error) {
	var view *jsjson.Object
	err := r.Read(func(s *api.Scope) error {
		if err := metadataAdministrator(s); err != nil {
			return err
		}
		move, err := watchMove(s, id)
		if err != nil {
			return err
		}
		view, err = h.watchView(s, move)
		return err
	})
	return view, err
}

func (h *seerrRoutes) watchViewResponse(r *api.Request, id string, status int) (api.Response, error) {
	view, err := h.readWatchView(r, id)
	return seerrResponse(status, view), err
}

func (h *seerrRoutes) watchItems(r *api.Request, id string) (api.Response, error) {
	var page any
	err := r.Read(func(s *api.Scope) error {
		if err := metadataAdministrator(s); err != nil {
			return err
		}
		move, err := watchMove(s, id)
		if err != nil {
			return err
		}
		num := api.Number(watchValue(r, "offset", "0"))
		if num != math.Trunc(num) || num < 0 || num > 1_000_000 {
			return api.Fail(400, "Choose a valid page.")
		}
		filter := watchValue(r, "filter", "all")
		if filter != "all" && filter != "add" && filter != "refused" {
			return api.Fail(400, "Choose a valid filter.")
		}
		people, err := watchPeople(s, move)
		if err != nil {
			return err
		}
		items, err := h.watchViewItems(s, move, people)
		if err != nil {
			return err
		}
		filtered := slices.DeleteFunc(items, func(item watchPlannedItem) bool {
			switch item.outcome {
			case "add", "added", "withdraw", "withdrawn", "create", "created":
				return filter == "refused"
			default:
				return filter == "add"
			}
		})
		profiles := map[string]media.Row{}
		for _, person := range people {
			profiles[scanText(person, "source_user_id")] = person
		}
		views := []any{}
		offset := int(num)
		for _, item := range filtered[min(offset, len(filtered)):min(offset+100, len(filtered))] {
			name, err := watchItemName(s, move, item)
			if err != nil {
				return err
			}
			profile, _, err := watchPersonNames(s, profiles[item.user])
			if err != nil {
				return err
			}
			views = append(views, seerrObject("sourceUserId", item.user, "profileName", profile,
				"kind", item.kind, "tmdbId", item.id, "titleId", item.title, "titleName", name, "outcome", item.outcome))
		}
		page = seerrObject("items", views, "total", len(filtered), "offset", offset)
		return nil
	})
	return seerrResponse(200, page), err
}

func watchItemName(s *api.Scope, move media.Row, item watchPlannedItem) (any, error) {
	if item.title != nil {
		row, err := firstRow(s, "SELECT name FROM titles WHERE id=?", item.title)
		return row["name"].JS(), err
	}
	if !creatingWatchTitle(move) {
		return nil, nil
	}
	row, err := watchDescriptor(s, move, item.kind, item.id)
	if err != nil || scanText(row, "state") != "described" {
		return nil, err
	}
	provider, err := jsjson.Parse(scanText(row, "provider"))
	if err != nil {
		return nil, err
	}
	return downloadNullable(watchDescriptorName(item.kind, provider)), nil
}
