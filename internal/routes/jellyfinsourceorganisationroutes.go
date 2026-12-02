package routes

import (
	"net/http"
	"regexp"
	"slices"
	"sync"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/nodepath"
)

const JellyfinOrganisationGroup = "jellyfin-organisation"
const organisationPath = "manage/jellyfin-organisation"
const organisationStale = "The Jellyfin connection or its server changed. This move cannot continue; start a new one."
const organisationStepMoved = "Another step ran first. Refresh to see where the move is."
const organisationNotRunning = "This move is no longer running."
const organisationNotReview = "This move is not waiting for review."
const organisationActive = "A move of collections and playlists is already in progress."
const organisationNoAccess = "This person cannot see this collection or playlist in Jellyfin."

var organisationRoute = regexp.MustCompile(`^manage/jellyfin-organisation(?:/runs(?:/([a-f0-9]{32})(?:(?:/(steps|confirm|cancel|groups))|(?:/people/([a-f0-9]{32}))|(?:/groups/([a-f0-9]{32})/(?:(members)|plans/([a-f0-9]{32}))))?)?)?$`)

type jellyfinSourceOrganisation struct {
	move    *jellyfinMigration
	running sync.Map
}

func (h *jellyfinSourceOrganisation) routes(withheld string) []api.Route {
	base := api.Route{Group: JellyfinOrganisationGroup, Method: "*", Path: organisationPath, NotReady: "Jellyfin organisation awaits review",
		Withheld: withheld, Handle: h.handle}
	more := base
	more.Path += "/...move"
	return []api.Route{base, more}
}

func (h *jellyfinSourceOrganisation) handle(r *api.Request) (api.Response, error) {
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	method := r.HTTP.Method
	class, limit := "write", 600
	if method == http.MethodGet {
		class, limit = "read", 240
	}
	if err := r.RateLimit(JellyfinOrganisationGroup+":"+class+":"+r.Device, limit); err != nil {
		return api.Response{}, err
	}
	match := organisationRoute.FindStringSubmatch(path)
	if match == nil {
		return api.Response{}, api.Fail(404, "Unknown endpoint.")
	}
	id, action, person, group, members, planPerson := match[1], match[2], match[3], match[4], match[5], match[6]
	reading := path == organisationPath || id != "" && (action == "groups" || members != "" || action == "" && person == "" && group == "")
	expected := http.MethodPost
	if reading {
		expected = http.MethodGet
	}
	if method != expected {
		return api.Response{}, api.Fail(405, "Use "+expected+".")
	}
	var body any
	var err error
	if !reading {
		body, err = r.ReadJSON()
		if err != nil {
			return api.Response{}, err
		}
	}
	status := http.StatusOK
	var result any
	switch {
	case id == "" && reading:
		err = h.move.read(r, func(s *api.Scope) error { var err error; result, err = h.status(s); return err })
	case id == "":
		status = http.StatusCreated
		result, err = h.start(r, body)
	case action == "groups" || members != "":
		err = h.move.read(r, func(s *api.Scope) error {
			run, err := organisationRun(s, id)
			if err != nil {
				return err
			}
			result, err = h.list(s, run, group, r.SearchPairs())
			return err
		})
	case reading:
		result, err = h.readView(r, id)
	case action == "steps":
		result, err = h.step(r, id, body)
	case action == "confirm":
		result, err = h.confirm(r, id, body)
	case action == "cancel":
		result, err = h.cancel(r, id)
	case person != "":
		result, err = h.choosePerson(r, id, person, body)
	default:
		result, err = h.choosePlan(r, id, group, planPerson, body)
	}
	return api.Response{Status: status, Body: result, CacheControl: "private, no-store"}, err
}

func organisationRun(q recordingQueries, id string) (media.Row, error) {
	row, err := migrationFirstRow(q, "SELECT * FROM jellyfin_organisation_runs WHERE id=?", id)
	if err == nil && row == nil {
		return nil, api.Fail(404, "This move is not available.")
	}
	return row, err
}

func organisationReview(q recordingQueries, id string) (media.Row, error) {
	row, err := organisationRun(q, id)
	if err == nil && scanText(row, "state") != "review" {
		return nil, api.Fail(409, organisationNotReview)
	}
	return row, err
}

func (h *jellyfinSourceOrganisation) stale(r *api.Request, id string) error {
	err := h.move.write(r, func(w *api.Writing) error {
		_, err := w.Exec("UPDATE jellyfin_organisation_runs SET state='stale',active=NULL,problem=?,updated_at=? WHERE id=? AND active=1",
			organisationStale, w.Now(), id)
		return err
	})
	if err != nil {
		return err
	}
	return api.Fail(409, organisationStale)
}

func (h *jellyfinSourceOrganisation) pin(r *api.Request, config jellyfinMetadataConfig, run media.Row) error {
	server, err := config.server(r.Context())
	if err != nil {
		return err
	}
	if server.id != scanText(run, "server_id") {
		return h.stale(r, scanText(run, "id"))
	}
	return nil
}

func (h *jellyfinSourceOrganisation) readView(r *api.Request, id string) (any, error) {
	var out any
	err := h.move.read(r, func(s *api.Scope) error {
		run, err := organisationRun(s, id)
		if err != nil {
			return err
		}
		out, err = h.view(s, run)
		return err
	})
	return out, err
}

func (h *jellyfinSourceOrganisation) start(r *api.Request, body any) (any, error) {
	if body == nil {
		body = jsjson.NewObject()
	}
	if _, err := api.StrictShape(body); err != nil {
		return nil, err
	}
	var config jellyfinMetadataConfig
	err := h.move.read(r, func(s *api.Scope) error {
		var err error
		config, err = h.move.configuration(s)
		if err != nil {
			return err
		}
		active, err := sourceRowExists(s, "SELECT 1 FROM jellyfin_organisation_runs WHERE active=1")
		if err != nil {
			return err
		}
		if active {
			return api.Fail(409, organisationActive)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	server, err := config.server(r.Context())
	if err != nil {
		return nil, err
	}
	id := randomHex(16)
	err = h.move.write(r, func(w *api.Writing) error {
		live, err := h.move.configuration(w)
		if err != nil {
			return err
		}
		if live.revision != config.revision {
			return api.Fail(409, organisationStale)
		}
		active, err := sourceRowExists(w, "SELECT 1 FROM jellyfin_organisation_runs WHERE active=1")
		if err != nil {
			return err
		}
		if active {
			return api.Fail(409, organisationActive)
		}
		_, err = w.Exec(`INSERT INTO jellyfin_organisation_runs (id,profile_id,account_id,config_revision,server_id,server_name,server_version,
			state,active,phase,step,cursor,created_at,updated_at) VALUES (?,?,?,?,?,?,?,'inventory',1,'people',0,'{}',?,?)`,
			id, w.Profile.ID, w.Profile.AccountID, config.revision, server.id, server.Name, server.Version, w.Now(), w.Now())
		return err
	})
	if err != nil {
		return nil, err
	}
	return h.readView(r, id)
}

func (h *jellyfinSourceOrganisation) cancel(r *api.Request, id string) (any, error) {
	if err := h.move.write(r, func(w *api.Writing) error {
		run, err := organisationRun(w, id)
		if err != nil {
			return err
		}
		if !slices.Contains([]string{"inventory", "review", "applying"}, scanText(run, "state")) {
			return api.Fail(409, organisationNotRunning)
		}
		_, err = w.Exec("UPDATE jellyfin_organisation_runs SET state='cancelled',active=NULL,updated_at=? WHERE id=?", w.Now(), id)
		return err
	}); err != nil {
		return nil, err
	}
	return h.readView(r, id)
}
func (h *jellyfinSourceOrganisation) step(r *api.Request, id string, body any) (any, error) {
	var run media.Row
	var config jellyfinMetadataConfig
	var step int64
	var duplicate bool
	err := h.move.read(r, func(s *api.Scope) error {
		v, err := api.StrictShape(body, api.Field{Name: "step", Check: api.Integer(1, 1_000_000)})
		if err != nil {
			return err
		}
		step = migrationCursorInt(v, "step")
		run, err = organisationRun(s, id)
		if err != nil {
			return err
		}
		current := int64(scanInt(run, "step"))
		duplicate = step == current && run["last_result"].Truthy()
		if duplicate {
			return nil
		}
		if step != current+1 {
			return api.Fail(409, organisationStepMoved)
		}
		switch scanText(run, "state") {
		case "review":
			return api.Fail(409, "Review and confirm the move before applying it.")
		case "inventory", "applying":
		default:
			return api.Fail(409, organisationNotRunning)
		}
		config, err = h.move.configuration(s)
		return err
	})
	if err != nil {
		return nil, err
	}
	if duplicate {
		view, err := h.readView(r, id)
		return migrationObject("step", step, "duplicate", true, "run", view), err
	}
	if _, held := h.running.LoadOrStore(id, struct{}{}); held {
		return nil, api.Fail(409, "A step is already running. Wait for it to finish.")
	}
	defer h.running.Delete(id)
	if config.revision != scanText(run, "config_revision") {
		return nil, h.stale(r, id)
	}
	phase := scanText(run, "phase")
	var prep migrationPrepared
	switch phase {
	case "people":
		prep, err = h.readPeople(r, config, run)
	case "groups":
		prep, err = h.readGroups(r, config, run)
	case "members":
		prep, err = h.readMembers(r, config, run)
	case "apply":
		prep, err = h.apply(r, config, run)
	default:
		err = api.Fail(409, organisationNotRunning)
	}
	if err != nil {
		if known, ok := err.(*api.Error); ok && known.Status != 409 {
			if update := h.move.write(r, func(w *api.Writing) error {
				_, e := w.Exec("UPDATE jellyfin_organisation_runs SET problem=?,updated_at=? WHERE id=? AND active=1", known.Message, w.Now(), id)
				return e
			}); update != nil {
				return nil, update
			}
		}
		return nil, err
	}
	if err := h.move.write(r, func(w *api.Writing) error {
		current, err := organisationRun(w, id)
		if err != nil {
			return err
		}
		for _, key := range []string{"state", "phase", "step", "cursor"} {
			if current[key].JS() != run[key].JS() {
				if scanText(current, "state") == "cancelled" {
					return api.Fail(409, "This move was cancelled. Nothing more was changed.")
				}
				return api.Fail(409, organisationStepMoved)
			}
		}
		fresh, err := h.move.configuration(w)
		if err != nil {
			return err
		}
		if fresh.revision != config.revision {
			return api.Fail(409, organisationStale)
		}
		result, err := prep.write(w)
		if err != nil {
			return err
		}
		last, err := migrationJSON(migrationObject("phase", phase, "result", result))
		if err != nil {
			return err
		}
		cursor, err := migrationJSON(prep.cursor)
		if err != nil {
			return err
		}
		at, done := w.Now(), flag(prep.done)
		_, err = w.Exec(`UPDATE jellyfin_organisation_runs SET phase=?,cursor=?,step=step+1,last_result=?,problem=NULL,updated_at=?,
			state=CASE WHEN ? THEN 'completed' ELSE state END, active=CASE WHEN ? THEN NULL ELSE active END,
			completed_at=CASE WHEN ? THEN ? ELSE completed_at END WHERE id=?`, prep.phase, cursor, last, at, done, done, done, at, id)
		return err
	}); err != nil {
		return nil, err
	}
	view, err := h.readView(r, id)
	return migrationObject("step", step, "duplicate", false, "run", view), err
}

type organisationGroupCursor struct {
	Start int64  `json:"start"`
	Total *int64 `json:"total"`
}

func organisationRef(id, source string) string { return api.Digest(id + ":" + source)[:32] }

func (h *jellyfinSourceOrganisation) readPeople(r *api.Request, config jellyfinMetadataConfig, run media.Row) (migrationPrepared, error) {
	people, err := config.migrationUsers(r.Context())
	if err != nil {
		return migrationPrepared{}, err
	}
	id, server := scanText(run, "id"), scanText(run, "server_id")
	return migrationPrepared{phase: "groups", cursor: organisationGroupCursor{}, write: func(w *api.Writing) (any, error) {
		for _, person := range people {
			kind := "skip"
			bound, err := migrationExternalTarget(w, server, "user", person.id)
			if err != nil {
				return nil, err
			}
			if bound != "" {
				kind = "binding"
			}
			decision, _ := migrationJSON(migrationObject("kind", kind))
			if _, err := w.Exec(`INSERT INTO jellyfin_organisation_people (run_id,ref,source_user_id,name,disabled,decision) VALUES (?,?,?,?,?,?)`,
				id, organisationRef(id, person.id), person.id, person.name, flag(person.disabled), decision); err != nil {
				return nil, err
			}
		}
		return migrationObject("people", len(people)), nil
	}}, nil
}

func (h *jellyfinSourceOrganisation) readGroups(r *api.Request, config jellyfinMetadataConfig, run media.Row) (migrationPrepared, error) {
	id := scanText(run, "id")
	var person media.Row
	err := h.move.read(r, func(s *api.Scope) error {
		var err error
		person, err = migrationFirstRow(s, "SELECT * FROM jellyfin_organisation_people WHERE run_id=? AND groups_state='pending' ORDER BY source_user_id LIMIT 1", id)
		return err
	})
	if err != nil {
		return migrationPrepared{}, err
	}
	if person == nil {
		return migrationSimpleStep("members", emptyDetail{}, false, migrationObject("groups", "read")), nil
	}
	cursor, err := jsjson.Parse(scanText(run, "cursor"))
	if err != nil {
		return migrationPrepared{}, err
	}
	user, ref := scanText(person, "source_user_id"), scanText(person, "ref")
	start := migrationCursorInt(cursor, "start")
	total, groups, err := config.organisationGroups(r.Context(), user, start)
	if err != nil {
		return migrationPrepared{}, err
	}
	next := start + int64(len(groups))
	previous := migrationInt(metadataField(cursor, "total"), 0, metadataSafeInt)
	phase := organisationGroupCursor{next, &total}
	state := ""
	switch {
	case total > 500:
		state = "too-many"
	case previous != nil && *previous != total:
		state = "unstable"
	case next >= total || len(groups) == 0:
		state = "read"
		if next != total {
			state = "unstable"
		}
	}
	if state != "" {
		phase = organisationGroupCursor{}
	}
	return migrationPrepared{phase: "groups", cursor: phase, write: func(w *api.Writing) (any, error) {
		if state == "too-many" || state == "unstable" {
			if _, err := w.Exec("DELETE FROM jellyfin_organisation_access WHERE run_id=? AND source_user_id=?", id, user); err != nil {
				return nil, err
			}
		} else {
			for _, group := range groups {
				if _, err := w.Exec(`INSERT OR IGNORE INTO jellyfin_organisation_groups (run_id,ref,source_id,kind,name,media_type) VALUES (?,?,?,?,?,?)`,
					id, organisationRef(id, group.id), group.id, group.kind, group.name, group.mediaType); err != nil {
					return nil, err
				}
				if _, err := w.Exec("INSERT OR IGNORE INTO jellyfin_organisation_access (run_id,source_id,source_user_id,state) VALUES (?,?,?,'pending')", id, group.id, user); err != nil {
					return nil, err
				}
			}
		}
		if state != "" {
			_, err := w.Exec("UPDATE jellyfin_organisation_people SET groups_state=? WHERE run_id=? AND ref=?", state, id, ref)
			return migrationObject("person", ref, "state", state), err
		}
		return migrationObject("person", ref, "read", next), nil
	}}, nil
}

func (h *jellyfinSourceOrganisation) readMembers(r *api.Request, config jellyfinMetadataConfig, run media.Row) (migrationPrepared, error) {
	id := scanText(run, "id")
	var access media.Row
	err := h.move.read(r, func(s *api.Scope) error {
		var err error
		access, err = migrationFirstRow(s, `SELECT a.*,g.kind FROM jellyfin_organisation_access a JOIN jellyfin_organisation_groups g ON g.run_id=a.run_id AND g.source_id=a.source_id
			WHERE a.run_id=? AND a.state='pending' ORDER BY a.source_id,a.source_user_id LIMIT 1`, id)
		return err
	})
	if err != nil {
		return migrationPrepared{}, err
	}
	if access == nil {
		return migrationPrepared{phase: "members", cursor: emptyDetail{}, write: func(w *api.Writing) (any, error) {
			_, err := w.Exec("UPDATE jellyfin_organisation_runs SET state='review' WHERE id=?", id)
			return migrationObject("review", true), err
		}}, nil
	}
	group, user := scanText(access, "source_id"), scanText(access, "source_user_id")
	state, members, err := config.readOrganisationMembers(r.Context(), group, scanText(access, "kind"), user)
	if err != nil {
		return migrationPrepared{}, err
	}
	return migrationPrepared{phase: "members", cursor: emptyDetail{}, write: func(w *api.Writing) (any, error) {
		var digest *string
		if state == "read" {
			count, err := organisationCount(w, `SELECT COALESCE(SUM(json_array_length(members)),0) FROM jellyfin_organisation_access WHERE run_id=? AND state='read'`, id)
			if err != nil {
				return nil, err
			}
			if count+len(members) > organisationRunMemberLimit {
				state = "too-large"
			} else {
				value, err := organisationMembersDigest(members)
				if err != nil {
					return nil, err
				}
				digest = &value
			}
		}
		if state != "read" {
			members = []organisationSourceMember{}
		}
		data, err := migrationJSON(members)
		if err != nil {
			return nil, err
		}
		_, err = w.Exec("UPDATE jellyfin_organisation_access SET state=?,members=?,members_digest=? WHERE run_id=? AND source_id=? AND source_user_id=?",
			state, data, digest, id, group, user)
		return migrationObject("group", organisationRef(id, group), "state", state), err
	}}, nil
}
