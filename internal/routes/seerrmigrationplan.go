package routes

import (
	"encoding/json"
	"slices"
	"strconv"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

type seerrPlannedRequest struct {
	id, outcome, detail                            string
	request                                        *seerrRequestSource
	fingerprint                                    string
	profile, title                                 string
	newTitle                                       *seerrNewTitle
	titleName                                      any
	year                                           any
	imported, missing                              []int
	group, reviewer, access, jellyfinBasis, target string
}

type seerrReviewedPlan struct {
	TitleKey      string  `json:"titleKey"`
	ProfileID     string  `json:"profileId"`
	Seasons       []int   `json:"seasons"`
	Reviewer      *string `json:"reviewerProfileId"`
	Access        string  `json:"access"`
	JellyfinBasis *string `json:"jellyfinBasis"`
}

func seerrReviewed(row media.Row) (*seerrReviewedPlan, error) {
	if raw := scanText(row, "reviewed_plan"); raw != "" {
		var v seerrReviewedPlan
		err := json.Unmarshal([]byte(raw), &v)
		return &v, err
	}
	return nil, nil
}

func seerrSeasonList(seasons []int) any {
	if seasons == nil {
		return nil
	}
	return seasons
}

func (p seerrPlannedRequest) titleKey() string {
	if p.title != "" {
		return p.title
	}
	return "new:" + watchItemKey(p.request.Kind, p.request.TMDB)
}

func (p seerrPlannedRequest) reviewed() *jsjson.Object {
	return seerrObject("titleKey", p.titleKey(), "profileId", p.target, "seasons", seerrSeasonList(p.imported),
		"reviewerProfileId", downloadNullable(p.reviewer), "access", p.access, "jellyfinBasis", p.jellyfinBasis)
}

func (p seerrPlannedRequest) refuse(outcome string) (seerrPlannedRequest, error) {
	p.outcome = outcome
	return p, nil
}

type seerrPlanner struct {
	s          *api.Scope
	m          media.Row
	scope      seerrIdentityScope
	country    string
	people     []media.Row
	users      map[string]media.Row
	decisions  map[string]seerrUserDecision
	identities map[string][]string
	titles     map[seerrWatchItem]seerrTitlePlan
	alternates *watchAlternates
}

func (h *seerrRoutes) planMigration(s *api.Scope, m media.Row, only []string) ([]seerrPlannedRequest, error) {
	rows, err := seerrMigrationRequestRows(s, m, only)
	if err != nil || len(rows) == 0 {
		return []seerrPlannedRequest{}, err
	}
	people, err := seerrMigrationPeople(s, m)
	if err != nil {
		return nil, err
	}
	index, err := h.seerrExactIdentities(s)
	if err != nil {
		return nil, err
	}
	planner := seerrPlanner{s: s, m: m, scope: h.migrationScope(m), country: h.country, people: people,
		users: map[string]media.Row{}, decisions: map[string]seerrUserDecision{}, identities: index, titles: map[seerrWatchItem]seerrTitlePlan{}}
	for _, user := range people {
		id := scanText(user, "source_user_id")
		d, err := seerrDecisionOf(user)
		if err != nil {
			return nil, err
		}
		planner.users[id], planner.decisions[id] = user, d
	}
	plan := make([]seerrPlannedRequest, 0, len(rows))
	now := s.Now()
	for _, row := range rows {
		p, err := planner.planRequest(row, now)
		if err != nil {
			return nil, err
		}
		plan = append(plan, p)
	}
	return plan, nil
}

func (p *seerrPlanner) planRequest(row media.Row, now int64) (seerrPlannedRequest, error) {
	out := seerrPlannedRequest{id: scanText(row, "source_request_id"), outcome: "import", titleName: "", year: 0, missing: []int{}}
	raw := scanText(row, "data")
	if raw == "null" {
		return out.refuse("source-unreadable")
	}
	var request seerrRequestSource
	if err := json.Unmarshal([]byte(raw), &request); err != nil {
		return out, err
	}
	value, err := jsjson.Parse(raw)
	if err != nil {
		return out, err
	}
	out.request = &request
	out.fingerprint = digestText(seerrJSON(value))
	out.titleName = "TMDB " + strconv.Itoa(request.TMDB)
	max := float64(now) + 300_000
	created, _ := jsdate.ParseSourceTimestamp(request.CreatedAt)
	updated, _ := jsdate.ParseSourceTimestamp(request.UpdatedAt)
	if created > max || updated > max {
		out.detail = "Seerr reports a request time in the future."
		return out.refuse("source-unreadable")
	}
	title, err := p.titleFor(seerrWatchItem{request.Kind, request.TMDB})
	if err != nil {
		return out, err
	}
	switch title.state {
	case "existing":
		out.title = scanText(title.row, "id")
		out.titleName = title.row["name"].JS()
		out.year = title.row["year"].JS()
	case "new":
		out.newTitle = title.newTitle
		out.titleName = watchDescriptorName(request.Kind, title.provider)
		out.year = metadataYear(metadataFirst(arrValue(title.provider, "release_date"), arrValue(title.provider, "first_air_date")))
	}
	imported, err := present(p.s.QueryRow("SELECT 1 FROM seerr_request_imports WHERE instance_id=? AND source_request_id=?", p.m["instance_id"].JS(), request.ID))
	if err != nil {
		return out, err
	}
	if imported {
		return out.refuse("imported-earlier")
	}
	if title.state == "source-error" {
		return out.refuse("title-source-error")
	}
	userID := request.RequestedBy.ID
	d, chosen := p.decisions[userID]
	if !chosen || d.kind == "skip" {
		return out.refuse("person-not-mapped")
	}
	reviewed, err := seerrReviewed(row)
	if err != nil {
		return out, err
	}
	return p.planForPerson(out, title, p.users[userID], d, reviewed)
}

type seerrTarget struct {
	key, profile, access, basis string
	live                        api.Profile
}

func (p *seerrPlanner) planTarget(user media.Row, d seerrUserDecision, reviewed *seerrReviewedPlan) (target seerrTarget, refusal, detail string, err error) {
	uid := scanText(user, "source_user_id")
	target.key, target.profile = d.profile, d.profile
	if d.newTarget() {
		target.key = "new:" + uid
		created, err := firstRow(p.s, "SELECT profile_id FROM seerr_migration_created WHERE migration_id=? AND source_user_id=?", p.m["id"].JS(), uid)
		if err != nil {
			return target, "", "", err
		}
		target.profile = scanText(created, "profile_id")
		if target.profile == "" {
			if reviewed != nil {
				return target, "new-target-unavailable", "", nil
			}
			problem, err := seerrNewTargetProblem(p.s, p.scope.instance, p.people, user, d)
			if problem != "" || err != nil {
				return target, "new-target-unavailable", problem, err
			}
		}
	}
	var profile api.Profile
	if target.profile != "" {
		var live bool
		profile, live, err = p.s.LiveProfile(target.profile)
		if !live || err != nil {
			return target, "profile-unavailable", "", err
		}
	} else {
		profile, err = seerrPlannedProfile(p.s, d)
		if err != nil {
			return target, "", "", err
		}
	}
	access := seerrProfileAccess(profile)
	if reviewed != nil {
		prior := reviewed.Access
		if prior == "" {
			prior = "requests"
		}
		if prior == "requests" && access == "history-only" {
			return target, "profile-unavailable", "", nil
		}
		if prior != access {
			return target, "permission-changed", "", nil
		}
	}
	if access == "history-only" && !d.history {
		return target, "profile-cannot-request", "", nil
	}
	if target.profile != "" {
		problem, err := seerrIdentityProblem(p.s, p.scope, user, target.profile)
		if problem != "" || err != nil {
			return target, "identity-conflict", "", err
		}
	}
	basis, err := seerrJellyfinBasis(p.s, p.scope, user, target.profile)
	if err != nil {
		return target, "", "", err
	}
	if reviewed != nil && reviewed.JellyfinBasis != nil {
		if *reviewed.JellyfinBasis != basis {
			return target, "identity-changed", "", nil
		}
		prior, err := seerrEarlierProfile(p.s, p.scope.instance, uid)
		if err != nil || prior != target.profile {
			return target, "identity-changed", "", err
		}
	}
	target.live, target.access, target.basis = profile, access, basis
	return target, "", "", nil
}

func (p *seerrPlanner) planForPerson(out seerrPlannedRequest, title seerrTitlePlan, user media.Row, d seerrUserDecision, reviewed *seerrReviewedPlan) (seerrPlannedRequest, error) {
	target, refusal, detail, err := p.planTarget(user, d, reviewed)
	if err != nil {
		return out, err
	}
	if refusal != "" {
		out.detail = detail
		return out.refuse(refusal)
	}
	out.profile, out.access, out.jellyfinBasis, out.target = target.profile, target.access, target.basis, target.key
	switch title.state {
	case "conflict":
		return out.refuse("title-conflict")
	case "identity-conflict":
		out.detail = title.detail
		return out.refuse("title-identity-conflict")
	case "unavailable":
		out.detail = title.detail
		return out.refuse("title-unavailable")
	}
	if reviewed != nil {
		same, err := sameSeerrReviewedTitle(p.s, p.m, reviewed, out)
		if err != nil {
			return out, err
		}
		if !same {
			return out.refuse("changed-in-lantern")
		}
	}
	if limit := target.live.AgeLimit; limit != nil && (title.age == nil || api.Number(title.age) > api.Number(limit)) {
		return out.refuse("not-classified-for-profile")
	}
	if out.title != "" {
		hidden, err := seerrPlanLibraryHidden(p.s, target, d, out.title)
		if err != nil {
			return out, err
		}
		if hidden {
			return out.refuse("outside-profile-libraries")
		}
	}
	request := out.request
	if request.Kind == "series" {
		out.imported = []int{}
		for _, season := range request.Seasons {
			if reviewed != nil && !slices.Contains(reviewed.Seasons, season.Season) {
				continue
			}
			if slices.Contains(title.seasons, season.Season) {
				out.imported = append(out.imported, season.Season)
			} else {
				out.missing = append(out.missing, season.Season)
			}
		}
		if len(out.imported) == 0 {
			return out.refuse("no-known-seasons")
		}
	}
	out.reviewer, err = p.requestReviewer(request, reviewed)
	if err != nil {
		return out, err
	}
	if out.title != "" && out.profile != "" {
		already, err := present(p.s.QueryRow("SELECT 1 FROM interests WHERE profile_id=? AND title_id=?", out.profile, out.title))
		if err != nil {
			return out, err
		}
		if already {
			return out.refuse("already-in-lantern")
		}
	}
	out.group = out.target + "|" + out.titleKey()
	return out, nil
}

func sameSeerrReviewedTitle(s *api.Scope, m media.Row, reviewed *seerrReviewedPlan, p seerrPlannedRequest) (bool, error) {
	if p.target != reviewed.ProfileID {
		return false, nil
	}
	if p.titleKey() == reviewed.TitleKey {
		return true, nil
	}
	if p.title == "" || reviewed.TitleKey != "new:"+watchItemKey(p.request.Kind, p.request.TMDB) {
		return false, nil
	}
	return present(s.QueryRow("SELECT 1 FROM seerr_imported_titles WHERE title_id=? AND migration_id=?", p.title, m["id"].JS()))
}

func seerrPlanLibraryHidden(s *api.Scope, target seerrTarget, d seerrUserDecision, title string) (bool, error) {
	if target.profile != "" {
		hidden, err := s.As(target.live).HiddenTitles([]any{title})
		return hidden[title], err
	}
	current, err := watchCurrentTitle(s, title)
	if err != nil || current != title {
		return current != title, err
	}
	if d.kind == "new-household" {
		return false, nil
	}
	libraries, err := seerrAccountLibraries(s, d.account)
	if err != nil || libraries == nil {
		return false, err
	}
	return present(s.QueryRow(`SELECT 1 FROM files WHERE title_id=? AND NOT EXISTS (
		SELECT 1 FROM files WHERE title_id=? AND library_id IN (SELECT value FROM json_each(?))) LIMIT 1`,
		title, title, seerrJSON(libraries)))
}

func (p *seerrPlanner) requestReviewer(request *seerrRequestSource, reviewed *seerrReviewedPlan) (string, error) {
	if request.ModifiedBy == nil {
		return "", nil
	}
	id := request.ModifiedBy.ID
	d := p.decisions[id]
	if d.kind != "profile" {
		return "", nil
	}
	_, live, err := p.s.LiveProfile(d.profile)
	if err != nil || !live {
		return "", err
	}
	user := p.users[id]
	problem, err := seerrIdentityProblem(p.s, p.scope, user, d.profile)
	if err != nil || problem != "" {
		return "", err
	}
	if reviewed != nil {
		if reviewed.JellyfinBasis != nil {
			earlier, err := seerrEarlierProfile(p.s, p.scope.instance, id)
			if err != nil || earlier != d.profile {
				return "", err
			}
		}
		if reviewed.Reviewer == nil || *reviewed.Reviewer != d.profile {
			return "", nil
		}
	}
	return d.profile, nil
}
