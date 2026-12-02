package routes

import (
	"slices"
	"strconv"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

var organisationLimits = []string{
	"Collections and video playlists are copied as Lantern organisation; no media, artwork or viewing state is copied.",
	"Each receiving profile gets its own private copy. Jellyfin sharing is not recreated; a shared playlist moves only to the people you choose.",
	"Only entries matched exactly to Lantern titles and episodes by Move from Jellyfin are added. Nothing is matched by name, year or episode number.",
	"Lantern collections hold films and series. Single episodes and seasons in a Jellyfin collection are listed and not added.",
	"Playing a playlist entry opens it on its own; Lantern does not play a playlist through or continue to the next entry.",
	"Music, photo and book lists, trickplay and plugin data are not moved.",
	"Moving again adds only new entries. Lantern edits, order and removals are kept; removed entries and playlists are never recreated.",
}

func organisationTargetView(p *organisationTarget) any {
	if p == nil {
		return nil
	}
	return migrationObject("profileId", p.profile, "profileName", p.name, "householdName", p.household)
}

func organisationProgressOf(q recordingQueries, run media.Row) (migrationProgress, error) {
	id, phase := scanText(run, "id"), scanText(run, "phase")
	switch phase {
	case "people":
		return migrationProgress{Label: "Reading people"}, nil
	case "groups":
		total, err := organisationCount(q, "SELECT COUNT(*) FROM jellyfin_organisation_people WHERE run_id=?", id)
		if err != nil {
			return migrationProgress{}, err
		}
		done, err := organisationCount(q, "SELECT COUNT(*) FROM jellyfin_organisation_people WHERE run_id=? AND groups_state<>'pending'", id)
		return migrationProgress{done, &total, "Reading collections and playlists"}, err
	case "members":
		total, err := organisationCount(q, "SELECT COUNT(*) FROM jellyfin_organisation_access WHERE run_id=?", id)
		if err != nil {
			return migrationProgress{}, err
		}
		done, err := organisationCount(q, "SELECT COUNT(*) FROM jellyfin_organisation_access WHERE run_id=? AND state<>'pending'", id)
		return migrationProgress{done, &total, "Reading entries"}, err
	default:
		total, err := organisationCount(q, "SELECT COUNT(*) FROM jellyfin_organisation_access WHERE run_id=? AND reviewed IS NOT NULL", id)
		if err != nil {
			return migrationProgress{}, err
		}
		done, err := organisationCount(q, "SELECT COUNT(*) FROM jellyfin_organisation_access WHERE run_id=? AND reviewed IS NOT NULL AND applied IS NOT NULL", id)
		return migrationProgress{done, &total, "Moving the reviewed collections and playlists"}, err
	}
}

type organisationSummary struct {
	Collections    int `json:"collections"`
	Playlists      int `json:"playlists"`
	Create         int `json:"create"`
	Update         int `json:"update"`
	Unchanged      int `json:"unchanged"`
	Skipped        int `json:"skipped"`
	Refused        int `json:"refused"`
	AttachMembers  int `json:"attachMembers"`
	RefusedMembers int `json:"refusedMembers"`
}

func organisationSummaryOf(e organisationEvaluation, state string) (organisationSummary, error) {
	var out organisationSummary
	for _, group := range e.groups {
		if scanText(group, "kind") == "collection" {
			out.Collections++
		} else {
			out.Playlists++
		}
	}
	applying := state == "applying" || state == "completed"
	for _, p := range e.plans {
		outcome := p.outcome
		if applying {
			r, err := storedOrganisationReview(p.row)
			if err != nil {
				return out, err
			}
			if r == nil {
				continue
			}
			outcome = r.Outcome
			out.AttachMembers += len(r.Attach)
		} else if outcome == "create" || outcome == "update" {
			out.AttachMembers += p.counts.Attach
		}
		out.RefusedMembers += p.counts.Refused
		switch outcome {
		case "create":
			out.Create++
		case "update":
			out.Update++
		case "unchanged":
			out.Unchanged++
		case "skip":
			out.Skipped++
		default:
			out.Refused++
		}
	}
	return out, nil
}

func (h *jellyfinSourceOrganisation) view(q recordingQueries, run media.Row) (*jsjson.Object, error) {
	e, err := evaluateOrganisation(q, run)
	if err != nil {
		return nil, err
	}
	state := scanText(run, "state")
	summary, err := organisationSummaryOf(e, state)
	if err != nil {
		return nil, err
	}
	blockers, warnings := []string{}, []string{}
	if state == "review" && summary.Create+summary.Update+summary.Unchanged == 0 {
		blockers = append(blockers, "Nothing is chosen to move. Choose who receives each collection or playlist.")
	}
	for _, kind := range []string{"playlist", "collection"} {
		shared := slices.ContainsFunc(e.plans, func(p organisationEvaluated) bool { return p.shared && scanText(p.group, "kind") == kind })
		if !shared {
			continue
		}
		if kind == "playlist" {
			warnings = append(warnings, "Some playlists are shared in Jellyfin. Lantern playlists are private: each person you choose gets their own copy, and nobody else sees it.")
		} else {
			warnings = append(warnings, "Jellyfin collections are seen by everyone with access to their libraries. Each receiving profile gets its own private copy with only the titles that profile can see.")
		}
	}
	if slices.ContainsFunc(e.plans, func(p organisationEvaluated) bool { return p.counts.Hidden > 0 }) {
		warnings = append(warnings, "Some entries are hidden by a profile’s age or library limit in Lantern and are not added for that profile.")
	}
	people := make([]*jsjson.Object, 0, len(e.people))
	for _, person := range e.people {
		t := e.targets[scanText(person, "source_user_id")]
		problem := t.problem
		if problem == "" {
			switch scanText(person, "groups_state") {
			case "too-many":
				problem = "Has more than 500 collections and playlists in Jellyfin; none of theirs were read."
			case "unstable":
				problem = "Their collections and playlists changed while being read; start again to include them."
			}
		}
		decision, err := jsjson.Parse(scanText(person, "decision"))
		if err != nil {
			return nil, err
		}
		people = append(people, migrationObject("ref", person["ref"].JS(), "sourceName", person["name"].JS(), "disabledInSource", person["disabled"].Truthy(),
			"decision", decision, "boundProfileId", migrationPtr(t.bound), "target", organisationTargetView(t.target), "problem", migrationPtr(problem)))
	}
	progress, err := organisationProgressOf(q, run)
	if err != nil {
		return nil, err
	}
	digest, err := organisationPlanDigest(run, e)
	if err != nil {
		return nil, err
	}
	return migrationObject("id", run["id"].JS(), "state", state, "phase", run["phase"].JS(), "step", run["step"].JS(),
		"server", migrationObject("id", run["server_id"].JS(), "name", run["server_name"].JS(), "version", run["server_version"].JS()),
		"createdAt", run["created_at"].JS(), "updatedAt", run["updated_at"].JS(), "completedAt", run["completed_at"].JS(), "problem", run["problem"].JS(),
		"progress", progress, "people", people, "summary", summary, "digest", digest, "canConfirm", state == "review" && len(blockers) == 0,
		"blockers", blockers, "warnings", warnings, "limits", organisationLimits), nil
}

func (h *jellyfinSourceOrganisation) status(q *api.Scope) (any, error) {
	config, _ := h.move.configView(q)
	settings := migrationObject("state", config.State)
	if problem, ok := config.Problem.Get(); ok {
		settings.Set("problem", problem)
	}
	active, err := migrationFirstRow(q, "SELECT * FROM jellyfin_organisation_runs WHERE active=1")
	if err != nil {
		return nil, err
	}
	var view any
	if active != nil {
		view, err = h.view(q, active)
		if err != nil {
			return nil, err
		}
	}
	recent, err := scanRows(q, "SELECT * FROM jellyfin_organisation_runs ORDER BY created_at DESC,rowid DESC LIMIT 10")
	if err != nil {
		return nil, err
	}
	runs := make([]*jsjson.Object, 0, len(recent))
	for _, run := range recent {
		runs = append(runs, migrationObject("id", run["id"].JS(), "state", run["state"].JS(), "serverName", run["server_name"].JS(), "createdAt", run["created_at"].JS()))
	}
	choices, err := scanRows(q, `SELECT p.*,a.name account_name,a.age_limit account_age_limit FROM profiles p JOIN accounts a ON a.id=p.account_id
		WHERE p.disabled=0 AND a.disabled=0 AND a.id<>'demo-household' ORDER BY a.name,p.name,p.id`)
	if err != nil {
		return nil, err
	}
	profiles := make([]*jsjson.Object, 0, len(choices))
	for _, p := range choices {
		id := scanText(p, "id")
		var bound string
		if active != nil {
			bound, err = organisationBoundUser(q, scanText(active, "server_id"), id)
			if err != nil {
				return nil, err
			}
		}
		profiles = append(profiles, migrationObject("id", id, "name", p["name"].JS(), "householdName", p["account_name"].JS(),
			"ageLimit", migrationEffectiveAge(p), "boundSourceUser", migrationPtr(bound)))
	}
	return migrationObject("configuration", settings, "active", view, "recent", runs, "profiles", profiles), nil
}

func (h *jellyfinSourceOrganisation) list(q *api.Scope, run media.Row, group string, pairs [][2]string) (any, error) {
	query := map[string]string{}
	for _, pair := range pairs {
		query[pair[0]] = pair[1]
	}
	var offset int
	if text, exists := query["offset"]; exists {
		n, ok := metadataInt(api.Number(text), 0, 1_000_000)
		if !ok {
			return nil, api.Fail(400, api.MessageInvalidFields)
		}
		offset = int(n)
	}
	if group == "" {
		if kind, exists := query["kind"]; exists && kind != "collection" && kind != "playlist" {
			return nil, api.Fail(400, api.MessageInvalidFields)
		}
	} else if !metadataReviewID.MatchString(query["person"]) {
		return nil, api.Fail(400, api.MessageInvalidFields)
	}
	e, err := evaluateOrganisation(q, run)
	if err != nil {
		return nil, err
	}
	if group != "" {
		for _, p := range e.plans {
			if scanText(p.group, "ref") != group || scanText(p.person, "ref") != query["person"] {
				continue
			}
			total := len(p.members)
			out := []*jsjson.Object{}
			for i, m := range p.members[min(offset, total):min(offset+50, total)] {
				var detail any
				if m.Type == "Episode" {
					s := m.SeriesName
					if m.Season != nil {
						s += " · S" + strconv.FormatInt(*m.Season, 10)
					}
					if m.Episode != nil {
						s += " E" + strconv.FormatInt(*m.Episode, 10)
					}
					detail = s
				}
				out = append(out, migrationObject("position", offset+i+1, "entryKey", m.Key, "sourceId", m.ID, "kind", m.Type, "name", m.Name, "detail", detail, "outcome", m.outcome))
			}
			return migrationObject("total", total, "offset", offset, "members", out), nil
		}
		return nil, api.Fail(404, organisationNoAccess)
	}
	matching := make([]media.Row, 0, len(e.groups))
	for _, g := range e.groups {
		if query["kind"] == "" || query["kind"] == scanText(g, "kind") {
			matching = append(matching, g)
		}
	}
	out := []*jsjson.Object{}
	total := len(matching)
	for _, g := range matching[min(offset, total):min(offset+50, total)] {
		source := scanText(g, "source_id")
		plans := []*jsjson.Object{}
		for _, p := range e.plans {
			if scanText(p.group, "source_id") != source {
				continue
			}
			reviewed, err := storedOrganisationReview(p.row)
			if err != nil {
				return nil, err
			}
			outcome, name := p.outcome, p.name
			if reviewed != nil {
				outcome = reviewed.Outcome
				if reviewed.Name != nil {
					name = reviewed.Name
				}
			}
			var added any
			if !p.row["applied"].IsNull() {
				added = scanInt(p.row, "applied_count")
			}
			plans = append(plans, migrationObject("personRef", p.person["ref"].JS(), "personName", p.person["name"].JS(),
				"decision", p.decision, "outcome", outcome, "nativeName", name, "members", p.counts, "shared", p.shared,
				"applied", p.row["applied"].JS(), "appliedReason", p.row["applied_reason"].JS(), "added", added, "nativeId", p.row["native_id"].JS()))
		}
		out = append(out, migrationObject("ref", g["ref"].JS(), "kind", g["kind"].JS(), "name", g["name"].JS(),
			"mediaType", g["media_type"].JS(), "audience", len(plans), "plans", plans))
	}
	return migrationObject("total", total, "offset", offset, "groups", out), nil
}

func (h *jellyfinSourceOrganisation) choosePerson(r *api.Request, id, ref string, raw any) (any, error) {
	err := h.move.write(r, func(w *api.Writing) error {
		wrap, err := api.StrictShape(raw, api.Field{Name: "decision", Check: migrationAny})
		if err != nil {
			return err
		}
		choice := metadataField(wrap, "decision")
		kind := migrationObjectText(choice, "kind")
		fields := []api.Field{{Name: "kind", Check: api.OneOf("binding", "profile", "skip")}}
		if kind == "profile" {
			fields = append(fields, api.Field{Name: "profileId", Check: api.Text(api.Matches(metadataReviewID))})
		}
		decision, err := api.StrictShape(choice, fields...)
		if err != nil {
			return err
		}
		run, err := organisationReview(w, id)
		if err != nil {
			return err
		}
		person, err := migrationFirstRow(w, "SELECT * FROM jellyfin_organisation_people WHERE run_id=? AND ref=?", id, ref)
		if err != nil {
			return err
		}
		if person == nil {
			return api.Fail(404, "This person is not part of the move.")
		}
		server, user := scanText(run, "server_id"), scanText(person, "source_user_id")
		switch kind {
		case "binding":
			id, err := migrationExternalTarget(w, server, "user", user)
			if err != nil {
				return err
			}
			if id == "" {
				return api.Fail(409, "This person was not moved to a Lantern profile. Choose a profile.")
			}
		case "profile":
			profile := migrationObjectText(decision, "profileId")
			target, err := organisationTargetOf(w, profile)
			if err != nil {
				return err
			}
			if target == nil {
				return api.Fail(409, "This profile is disabled or no longer available.")
			}
			bound, err := organisationBoundUser(w, server, profile)
			if err != nil {
				return err
			}
			if bound != "" && bound != user {
				return api.Fail(409, "This profile belongs to another Jellyfin person.")
			}
		}
		data, err := migrationJSON(decision)
		if err != nil {
			return err
		}
		if _, err := w.Exec("UPDATE jellyfin_organisation_people SET decision=? WHERE run_id=? AND ref=?", data, id, ref); err != nil {
			return err
		}
		_, err = w.Exec("UPDATE jellyfin_organisation_runs SET updated_at=? WHERE id=?", w.Now(), id)
		return err
	})
	if err != nil {
		return nil, err
	}
	return h.readView(r, id)
}

func (h *jellyfinSourceOrganisation) choosePlan(r *api.Request, id, group, person string, raw any) (any, error) {
	err := h.move.write(r, func(w *api.Writing) error {
		input, err := api.StrictShape(raw, api.Field{Name: "decision", Check: api.OneOf("import", "skip")})
		if err != nil {
			return err
		}
		if _, err := organisationReview(w, id); err != nil {
			return err
		}
		result, err := w.Exec(`UPDATE jellyfin_organisation_access SET decision=? WHERE run_id=?
			AND source_id=(SELECT source_id FROM jellyfin_organisation_groups WHERE run_id=? AND ref=?)
			AND source_user_id=(SELECT source_user_id FROM jellyfin_organisation_people WHERE run_id=? AND ref=?)`,
			migrationObjectText(input, "decision"), id, id, group, id, person)
		if err != nil {
			return err
		}
		count, err := result.RowsAffected()
		if err != nil {
			return err
		}
		if count == 0 {
			return api.Fail(404, organisationNoAccess)
		}
		_, err = w.Exec("UPDATE jellyfin_organisation_runs SET updated_at=? WHERE id=?", w.Now(), id)
		return err
	})
	if err != nil {
		return nil, err
	}
	return h.readView(r, id)
}
func (h *jellyfinSourceOrganisation) confirm(r *api.Request, id string, raw any) (any, error) {
	var run media.Row
	var config jellyfinMetadataConfig
	var digest string
	var duplicate bool
	err := h.move.read(r, func(s *api.Scope) error {
		body, err := api.StrictShape(raw, api.Field{Name: "digest", Check: api.Text(api.Matches(migrationDigestShape))},
			api.Field{Name: "acknowledge", Check: func(v any) (any, bool) { return v, v == true }})
		if err != nil {
			return err
		}
		digest = migrationObjectText(body, "digest")
		run, err = organisationRun(s, id)
		if err != nil {
			return err
		}
		duplicate = scanText(run, "confirmed_digest") == digest
		if duplicate {
			return nil
		}
		if scanText(run, "state") != "review" {
			return api.Fail(409, organisationNotReview)
		}
		config, err = h.move.configuration(s)
		return err
	})
	if err != nil {
		return nil, err
	}
	if duplicate {
		v, err := h.readView(r, id)
		return migrationObject("duplicate", true, "run", v), err
	}
	if config.revision != scanText(run, "config_revision") {
		return nil, h.stale(r, id)
	}
	if err := h.pin(r, config, run); err != nil {
		return nil, err
	}
	err = h.move.write(r, func(w *api.Writing) error {
		live, err := organisationReview(w, id)
		if err != nil {
			return err
		}
		cfg, err := h.move.configuration(w)
		if err != nil {
			return err
		}
		if cfg.revision != scanText(live, "config_revision") {
			return api.Fail(409, organisationStale)
		}
		evaluation, err := evaluateOrganisation(w, live)
		if err != nil {
			return err
		}
		current, err := organisationPlanDigest(live, evaluation)
		if err != nil {
			return err
		}
		if digest != current {
			return api.Fail(409, "Something changed since you reviewed this move. Review it again; nothing was changed.")
		}
		summary, err := organisationSummaryOf(evaluation, "review")
		if err != nil {
			return err
		}
		if summary.Create+summary.Update+summary.Unchanged == 0 {
			return api.Fail(409, "Nothing is chosen to move. Choose who receives each collection or playlist.")
		}
		for _, plan := range evaluation.plans {
			encoded, err := migrationJSON(plan.reviewed())
			if err != nil {
				return err
			}
			if _, err := w.Exec("UPDATE jellyfin_organisation_access SET decision=?,reviewed=? WHERE run_id=? AND source_id=? AND source_user_id=?",
				plan.decision, encoded, id, plan.row["source_id"].JS(), plan.row["source_user_id"].JS()); err != nil {
				return err
			}
		}
		now := w.Now()
		_, err = w.Exec(`UPDATE jellyfin_organisation_runs SET state='applying',phase='apply',cursor='{}',
			confirmed_digest=?,confirmed_at=?,updated_at=? WHERE id=?`, digest, now, now, id)
		return err
	})
	if err != nil {
		return nil, err
	}
	v, err := h.readView(r, id)
	return migrationObject("duplicate", false, "run", v), err
}
