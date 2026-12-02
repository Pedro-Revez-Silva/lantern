package routes

import (
	"fmt"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/media"
)

func (h *seerrRoutes) confirmMigration(r *api.Request, id string) (api.Response, error) {
	digest, err := watchReviewInput(r, "digest")
	if err != nil {
		return api.Response{}, err
	}
	var m media.Row
	err = r.Read(func(s *api.Scope) error {
		var err error
		m, err = seerrMigrationRow(s, id)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if scanText(m, "reviewed_digest") == digest {
		return h.migrationDuplicateResponse(r, id, true)
	}
	if scanText(m, "state") != "review" {
		return api.Response{}, api.Fail(409, "This move is not waiting for confirmation.")
	}
	config, err := h.readyMigration(r, m)
	if err != nil {
		return api.Response{}, err
	}
	if _, err := h.pinMigration(r, m, config); err != nil {
		return api.Response{}, err
	}
	err = r.Write(func(w *api.Writing) error { return h.commitMigrationReview(w, id, config, digest) })
	if err != nil {
		return api.Response{}, err
	}
	return h.migrationDuplicateResponse(r, id, false)
}

func (h *seerrRoutes) commitMigrationReview(w *api.Writing, id string, config arrSeerrConfig, digest string) error {
	s := &w.Scope
	if err := metadataAdministrator(s); err != nil {
		return err
	}
	m, err := seerrMigrationRow(s, id)
	if err != nil {
		return err
	}
	if scanText(m, "state") != "review" {
		return api.Fail(409, watchMoved)
	}
	if !seerrConfigMatches(m, config) {
		return api.Fail(409, watchStale)
	}
	plan, err := h.planMigration(s, m, nil)
	if err != nil {
		return err
	}
	users, err := seerrMigrationPeople(s, m)
	if err != nil {
		return err
	}
	decisions := make([]seerrUserDecision, 0, len(users))
	scope := seerrScopeOf(config)
	for _, user := range users {
		d, err := seerrDecisionOf(user)
		if err != nil {
			return err
		}
		problem, err := seerrDecisionProblem(s, scope, users, user, d)
		if err != nil {
			return err
		}
		if problem != "" {
			return api.Fail(409, "A chosen profile changed since the review. Review the people again.")
		}
		decisions = append(decisions, d)
	}
	current, err := seerrMigrationDigest(s, m, config, users, plan)
	if err != nil {
		return err
	}
	if current != digest {
		return api.Fail(409, "Something changed in Lantern or Seerr since this review. Review it again before confirming.")
	}
	for i, user := range users {
		if err := retainSeerrReviewedPerson(w, id, scope, user, decisions[i]); err != nil {
			return err
		}
	}
	for _, p := range plan {
		var reviewed any
		if p.outcome == "import" {
			reviewed = seerrJSON(p.reviewed())
		}
		if _, err := w.Exec(`UPDATE seerr_migration_requests SET outcome=?,detail=?,group_key=?,reviewed_plan=?
			WHERE migration_id=? AND source_request_id=?`,
			p.outcome, downloadNullable(p.detail), downloadNullable(p.group), reviewed, id, p.id); err != nil {
			return err
		}
	}
	_, err = w.Exec(`UPDATE seerr_migrations SET state='applying',reviewed_digest=?,confirmed_by=?,cursor=?,updated_at=? WHERE id=?`,
		digest, w.Profile.ID, seerrJSON(seerrMigrationCursor{Phase: "people"}), w.Now(), id)
	return err
}

func retainSeerrReviewedPerson(w *api.Writing, migration string, scope seerrIdentityScope, user media.Row, d seerrUserDecision) error {
	s := &w.Scope
	id := scanText(user, "source_user_id")
	profile, access := d.profile, "history-only"
	if d.newTarget() {
		profile = "new:" + id
		target, err := seerrTargetBasis(s, d)
		if err != nil {
			return err
		}
		if _, err := w.Exec("INSERT INTO seerr_migration_reviewed_targets (migration_id,source_user_id,target_basis) VALUES (?,?,?)", migration, id, target); err != nil {
			return err
		}
	} else if d.kind == "profile" {
		live, ok, err := s.LiveProfile(profile)
		if err != nil || !ok {
			return err
		}
		access = seerrProfileAccess(live)
	} else {
		return nil
	}
	basis, err := seerrJellyfinBasis(s, scope, user, d.profile)
	if err != nil {
		return err
	}
	prior, err := seerrEarlierProfile(s, scope.instance, id)
	if err != nil {
		return err
	}
	_, err = w.Exec(`INSERT INTO seerr_migration_reviewed_people (migration_id,source_user_id,profile_id,access,jellyfin_basis,seerr_basis)
		VALUES (?,?,?,?,?,?)`, migration, id, profile, access, basis, downloadNullable(prior))
	return err
}

type seerrNewPerson struct {
	user     media.Row
	decision seerrUserDecision
}

func bindSeerrPeople(w *api.Writing, m media.Row, scope seerrIdentityScope) error {
	s := &w.Scope
	id := m["id"].JS()
	rows, err := scanAll(s, "SELECT * FROM seerr_migration_reviewed_people WHERE migration_id=?", id)
	if err != nil {
		return err
	}
	reviewed := map[string]media.Row{}
	for _, row := range rows {
		reviewed[scanText(row, "source_user_id")] = row
	}
	users, err := seerrMigrationPeople(s, m)
	if err != nil {
		return err
	}
	var creatable, existing []seerrNewPerson
	for _, user := range users {
		d, err := seerrDecisionOf(user)
		if err != nil {
			return err
		}
		if d.kind == "profile" {
			existing = append(existing, seerrNewPerson{user, d})
			continue
		}
		if !d.newTarget() {
			continue
		}
		p := reviewed[scanText(user, "source_user_id")]
		ok, err := seerrCanCreateReviewed(s, m, scope, users, user, p, d)
		if err != nil {
			return err
		}
		if ok {
			creatable = append(creatable, seerrNewPerson{user, d})
		}
	}
	now := w.Now()
	for _, p := range creatable {
		if err := createSeerrTarget(w, m, p, now); err != nil {
			return err
		}
	}
	for _, p := range existing {
		uid := scanText(p.user, "source_user_id")
		allowed, err := seerrCanBindReviewed(s, scope, p, reviewed[uid], len(reviewed) != 0)
		if err != nil {
			return err
		}
		if allowed {
			if err := bindSeerrPerson(w, scope.instance, uid, p.decision.profile, now); err != nil {
				return err
			}
		}
	}
	return nil
}

func seerrCanCreateReviewed(s *api.Scope, m media.Row, scope seerrIdentityScope, users []media.Row, user, reviewed media.Row, d seerrUserDecision) (bool, error) {
	id, uid := m["id"].JS(), user["source_user_id"].JS()
	created, err := present(s.QueryRow("SELECT 1 FROM seerr_migration_created WHERE migration_id=? AND source_user_id=?", id, uid))
	if err != nil || created {
		return false, err
	}
	pinned, err := firstRow(s, "SELECT target_basis FROM seerr_migration_reviewed_targets WHERE migration_id=? AND source_user_id=?", id, uid)
	if err != nil || pinned == nil || reviewed == nil {
		return false, err
	}
	target, err := seerrTargetBasis(s, d)
	if err != nil || target != scanText(pinned, "target_basis") {
		return false, err
	}
	jellyfin, err := seerrJellyfinBasis(s, scope, user, "")
	if err != nil || jellyfin != scanText(reviewed, "jellyfin_basis") {
		return false, err
	}
	problem, err := seerrNewTargetProblem(s, scope.instance, users, user, d)
	return problem == "", err
}

func seerrCanBindReviewed(s *api.Scope, scope seerrIdentityScope, p seerrNewPerson, reviewed media.Row, hasReview bool) (bool, error) {
	profile := p.decision.profile
	_, live, err := s.LiveProfile(profile)
	if err != nil || !live {
		return false, err
	}
	problem, err := seerrIdentityProblem(s, scope, p.user, profile)
	if err != nil || problem != "" {
		return false, err
	}
	if !hasReview {
		return true, nil
	}
	if scanText(reviewed, "profile_id") != profile {
		return false, nil
	}
	basis, err := seerrJellyfinBasis(s, scope, p.user, profile)
	if err != nil || scanText(reviewed, "jellyfin_basis") != basis {
		return false, err
	}
	if pinned := scanText(reviewed, "seerr_basis"); pinned != "" {
		prior, err := seerrEarlierProfile(s, scope.instance, scanText(p.user, "source_user_id"))
		return prior == pinned, err
	}
	return true, nil
}

func bindSeerrPerson(w *api.Writing, instance, user, profile string, now int64) error {
	s := &w.Scope
	previous, err := seerrEarlierProfile(s, instance, user)
	if err != nil {
		return err
	}
	if previous == profile {
		return nil
	}
	if previous != "" {
		return api.Fail(409, "This external identity is already bound to another native record.")
	}
	target, err := present(s.QueryRow("SELECT 1 FROM profiles WHERE id=?", profile))
	if err != nil {
		return err
	}
	if !target {
		return api.Fail(404, "The native record for this external identity does not exist.")
	}
	taken, err := present(s.QueryRow("SELECT 1 FROM external_identities WHERE source='seerr' AND server_id=? AND kind='user' AND native_id=?", instance, profile))
	if err != nil {
		return err
	}
	if taken {
		return api.Fail(409, "This native profile is already bound to another external user.")
	}
	_, err = w.Exec("INSERT INTO external_identities (source,server_id,kind,external_id,native_id,created_at) VALUES ('seerr',?,'user',?,?,?)",
		instance, user, profile, now)
	return err
}

func createSeerrTarget(w *api.Writing, m media.Row, p seerrNewPerson, now int64) error {
	d := p.decision
	profile, account := randomID(), d.account
	actor := m["confirmed_by"].JS()
	instance, uid, sourceName := scanText(m, "instance_id"), scanText(p.user, "source_user_id"), p.user["name"].JS()
	name := jsstring.Trim(d.name)
	event, subject := "migration-profile-created", profile
	if d.kind == "new-profile" {
		if _, err := w.Exec(`INSERT INTO profiles (id,account_id,name,avatar,age_limit,can_request,can_record,is_manager,disabled)
			VALUES (?,?,?,'sage',?,0,0,0,0)`, profile, account, name, d.age); err != nil {
			return err
		}
	} else {
		account = randomID()
		sentinel := "seerr-migration-pending:" + randomID()
		if _, err := w.Exec(`INSERT INTO accounts (id,username,name,password,is_admin,can_request,can_record,disabled,age_limit,external_id)
			VALUES (?,?,?,?,0,0,0,0,?,?)`, account, jsunicode.UsernameKey(d.username), name, sentinel, d.age, "seerr-migration:"+instance+":"+uid); err != nil {
			return err
		}
		if _, err := w.Exec(`INSERT INTO profiles (id,account_id,name,avatar,age_limit,can_request,can_record,is_manager,disabled)
			VALUES (?,?,?,'amber',NULL,0,0,1,0)`, profile, account, name); err != nil {
			return err
		}
		if _, err := w.Exec(`INSERT INTO seerr_migration_activations
			(account_id,profile_id,instance_id,source_user_id,source_name,sentinel,migration_id,created_at)
			VALUES (?,?,?,?,?,?,?,?)`, account, profile, instance, uid, sourceName, sentinel, m["id"].JS(), now); err != nil {
			return err
		}
		event, subject = "migration-account-created", account
	}
	if err := bindSeerrPerson(w, instance, uid, profile, now); err != nil {
		return err
	}
	if _, err := w.Exec("INSERT INTO seerr_migration_created (migration_id,source_user_id,kind,account_id,profile_id,created_at) VALUES (?,?,?,?,?,?)",
		m["id"].JS(), uid, d.kind, account, profile, now); err != nil {
		return err
	}
	return identityEvent(w, account, actor, event, subject, seerrObject("source", "seerr", "sourceName", sourceName))
}

func pendingSeerrRequestGroups(s *api.Scope, m media.Row) ([][]media.Row, error) {
	rows, err := scanAll(s, `SELECT source_request_id,group_key,fingerprint,route_digest FROM seerr_migration_requests
		WHERE migration_id=? AND outcome='import' AND applied_at IS NULL ORDER BY position`, m["id"].JS())
	if err != nil {
		return nil, err
	}
	groups := [][]media.Row{}
	indexes := map[string]int{}
	for _, row := range rows {
		key := scanText(row, "group_key")
		i, seen := indexes[key]
		if !seen {
			i = len(groups)
			indexes[key] = i
			groups = append(groups, nil)
		}
		groups[i] = append(groups[i], row)
	}
	size := 0
	for i, group := range groups {
		if size >= 25 {
			return groups[:i], nil
		}
		size += len(group)
	}
	return groups, nil
}

func (h *seerrRoutes) applyMigrationRequests(r *api.Request, m media.Row, c seerrMigrationCursor, config arrSeerrConfig) (seerrPreparedStep, error) {
	var groups [][]media.Row
	err := r.Read(func(s *api.Scope) error {
		var err error
		groups, err = pendingSeerrRequestGroups(s, m)
		return err
	})
	if err != nil {
		return seerrPreparedStep{}, err
	}
	if len(groups) == 0 {
		return seerrPreparedStep{"Finished.", func(*api.Writing, media.Row) (seerrMigrationCursor, string, error) {
			c.Phase = "done"
			return c, "completed", nil
		}}, nil
	}
	reread := map[string]string{}
	total := 0
	for _, group := range groups {
		total += len(group)
		for _, row := range group {
			id := scanText(row, "source_request_id")
			state, current, route, err := h.source.sourceSeerrRequest(r.Context(), config, id)
			if err != nil {
				return seerrPreparedStep{}, err
			}
			switch state {
			case "removed":
				reread[id] = "removed-from-seerr"
			case "unreadable":
				reread[id] = "source-unreadable"
			default:
				pinned := scanText(row, "route_digest")
				if arrHash(current) != scanText(row, "fingerprint") || (pinned != "" && pinned != route.digest) {
					reread[id] = "changed-in-seerr"
				}
			}
		}
	}
	return seerrPreparedStep{fmt.Sprintf("Added %d Seerr requests.", total), func(w *api.Writing, m media.Row) (seerrMigrationCursor, string, error) {
		return c, "", h.commitSeerrRequestGroups(w, m, groups, reread)
	}}, nil
}

type seerrGroupResult struct {
	id, outcome, detail, interest string
}

func (h *seerrRoutes) commitSeerrRequestGroups(w *api.Writing, m media.Row, groups [][]media.Row, reread map[string]string) error {
	now := w.Now()
	for _, rows := range groups {
		unchanged := make([]string, 0, len(rows))
		results := make([]seerrGroupResult, 0, len(rows))
		for _, row := range rows {
			id := scanText(row, "source_request_id")
			if changed := reread[id]; changed != "" {
				results = append(results, seerrGroupResult{id: id, outcome: changed})
			} else {
				unchanged = append(unchanged, id)
			}
		}
		if len(unchanged) > 0 {
			plan, err := h.planMigration(&w.Scope, m, unchanged)
			if err != nil {
				return err
			}
			applied, err := h.applySeerrGroup(w, m, plan, now)
			if err != nil {
				return err
			}
			results = append(results, applied...)
		}
		for _, p := range results {
			if _, err := w.Exec(`UPDATE seerr_migration_requests SET outcome=?,detail=?,interest_id=?,applied_at=?
				WHERE migration_id=? AND source_request_id=?`, p.outcome, downloadNullable(p.detail), downloadNullable(p.interest), now, m["id"].JS(), p.id); err != nil {
				return err
			}
		}
	}
	return nil
}

type seerrGroupDecision struct {
	state                                     string
	seasons                                   []int
	requestedAt, updatedAt, reviewer, quality string
	statuses                                  []string
}

func groupSeerrRequests(members []seerrPlannedRequest) seerrGroupDecision {
	active := make([]seerrPlannedRequest, 0, len(members))
	d := seerrGroupDecision{state: "declined", requestedAt: members[0].request.CreatedAt, updatedAt: members[0].request.UpdatedAt}
	statuses := map[string]bool{}
	for _, p := range members {
		req := p.request
		d.requestedAt = min(d.requestedAt, req.CreatedAt)
		d.updatedAt = max(d.updatedAt, req.UpdatedAt)
		statuses[req.Status] = true
		if req.Status != "declined" {
			active = append(active, p)
		}
	}
	deciding := members
	if len(active) > 0 {
		deciding = active
		d.state = "approved"
	}
	seasonSet := map[int]bool{}
	reviewers := map[string]bool{}
	qualities := map[string]bool{}
	for _, p := range deciding {
		if p.request.Status == "pending" {
			d.state = "pending"
		} else {
			reviewers[p.reviewer] = true
		}
		qualities[p.request.Quality] = true
		for _, season := range p.imported {
			seasonSet[season] = true
		}
	}
	if members[0].request.Kind == "series" {
		d.seasons = make([]int, 0, len(seasonSet))
		for season := range seasonSet {
			d.seasons = append(d.seasons, season)
		}
		slices.Sort(d.seasons)
	}
	if d.state != "pending" && len(reviewers) == 1 {
		for reviewer := range reviewers {
			d.reviewer = reviewer
		}
	}
	d.quality = "standard"
	switch {
	case len(qualities) == 2:
		d.quality = "both"
	case qualities["4k"]:
		d.quality = "4k"
	}
	for status := range statuses {
		d.statuses = append(d.statuses, status)
	}
	slices.Sort(d.statuses)
	return d
}

func (h *seerrRoutes) applySeerrGroup(w *api.Writing, m media.Row, members []seerrPlannedRequest, now int64) ([]seerrGroupResult, error) {
	importable := make([]seerrPlannedRequest, 0, len(members))
	out := make([]seerrGroupResult, 0, len(members))
	for _, p := range members {
		if p.outcome == "import" {
			importable = append(importable, p)
		} else {
			out = append(out, seerrGroupResult{id: p.id, outcome: p.outcome, detail: p.detail})
		}
	}
	if len(importable) == 0 {
		return out, nil
	}
	first := importable[0]
	title := first.title
	if title == "" {
		var err error
		title, err = h.createMigratedSeerrTitle(w, m, first, now)
		if err != nil {
			return nil, err
		}
		if title == "" {
			for _, p := range importable {
				out = append(out, seerrGroupResult{id: p.id, outcome: "changed-in-lantern"})
			}
			return out, nil
		}
	}
	already, err := present(w.QueryRow("SELECT 1 FROM interests WHERE profile_id=? AND title_id=?", first.profile, title))
	if err != nil {
		return nil, err
	}
	outcome, interest := "already-in-lantern", ""
	if !already {
		outcome, interest = "imported", randomID()
		if err := addSeerrRequestHold(w, m, first.profile, title, interest, groupSeerrRequests(importable), now); err != nil {
			return nil, err
		}
	}
	for _, p := range importable {
		if err := recordSeerrProvenance(w, m, p, title, interest, outcome, now); err != nil {
			return nil, err
		}
		out = append(out, seerrGroupResult{id: p.id, outcome: outcome, interest: interest})
	}
	return out, nil
}

func seerrSQLiteTime(iso string) string {
	return strings.Replace(iso[:min(len(iso), 19)], "T", " ", 1)
}

func addSeerrRequestHold(w *api.Writing, m media.Row, profile, title, interest string, d seerrGroupDecision, now int64) error {
	requested := seerrSQLiteTime(d.requestedAt)
	if _, err := w.Exec("INSERT INTO interests (id,profile_id,title_id,requested_at) VALUES (?,?,?,?)", interest, profile, title, requested); err != nil {
		return err
	}
	if _, err := w.Exec("INSERT INTO request_decisions (interest_id,state,seasons,note,reviewed_by,updated_at) VALUES (?,?,?,?,?,?)",
		interest, d.state, seerrJSON(seerrSeasonList(d.seasons)), "", downloadNullable(d.reviewer), seerrSQLiteTime(d.updatedAt)); err != nil {
		return err
	}
	if _, err := w.Exec("INSERT INTO request_events (id,title_id,profile_id,kind,occurred_at) VALUES (?,?,?,'requested',?)", randomID(), title, profile, requested); err != nil {
		return err
	}
	return RecordImportedRequestHold(w, ImportedRequestHold{InterestID: interest, InstanceID: scanText(m, "instance_id"), MigrationID: scanText(m, "id"),
		Quality: d.quality, SourceStatuses: d.statuses, CreatedAt: now})
}

func recordSeerrProvenance(w *api.Writing, m media.Row, p seerrPlannedRequest, title, interest, outcome string, now int64) error {
	req := p.request
	row, err := firstRow(w, "SELECT route,route_digest FROM seerr_migration_requests WHERE migration_id=? AND source_request_id=?", m["id"].JS(), req.ID)
	if err != nil {
		return err
	}
	route := row["route"].JS()
	var routeState, routeVersion, routeDigest any
	if route != nil {
		raw, err := jsjson.Parse(api.JSString(route))
		if err != nil {
			return err
		}
		fields, ok := arrValue(raw, "fields").(*jsjson.Object)
		if !ok {
			return api.ErrUnproven
		}
		routeState, routeVersion, routeDigest = seerrStoredRouteState(fields), arrValue(raw, "v"), row["route_digest"].JS()
	}
	var reviewer any
	if req.ModifiedBy != nil {
		reviewer = req.ModifiedBy.ID
	}
	_, err = w.Exec(`INSERT INTO seerr_request_imports
		(instance_id,source_request_id,migration_id,interest_id,title_id,profile_id,outcome,kind,tmdb_id,quality,source_status,source_availability,
		seasons,requested_at,source_updated_at,requested_by,modified_by,modified_by_profile,fingerprint,imported_at,route,route_state,route_version,route_digest)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		m["instance_id"].JS(), req.ID, m["id"].JS(), downloadNullable(interest), title, p.profile, outcome, req.Kind, req.TMDB, req.Quality,
		req.Status, req.Availability, seerrJSON(req.Seasons), req.CreatedAt, req.UpdatedAt, req.RequestedBy.ID, reviewer, downloadNullable(p.reviewer),
		p.fingerprint, now, route, routeState, routeVersion, routeDigest)
	return err
}
