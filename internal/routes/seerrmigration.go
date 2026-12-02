package routes

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/media"
	"lantern/internal/store"
)

const seerrMigrationPath = seerrPath + "/migrations"
const seerrMigrationAlreadyActive = "A move from Seerr is already in progress. Continue or cancel it first."
const seerrChurn = "Seerr’s list kept changing while Lantern read it. Start a new move when Seerr is quiet."

var seerrMigrationTables = []store.Table{
	{Name: "seerr_migrations", Columns: []string{"id", "state", "active", "cursor", "read_limits"}},
	{Name: "seerr_migration_users", Columns: []string{"migration_id", "source_user_id", "decision", "proof", "fingerprint"}},
	{Name: "seerr_migration_requests", Columns: []string{"migration_id", "source_request_id", "position", "data", "route", "route_digest", "outcome", "reviewed_plan"}},
	{Name: "seerr_migration_titles", Columns: []string{"migration_id", "kind", "tmdb_id", "state", "imdb_id", "tvdb_id", "tvdb_state"}},
	{Name: "seerr_migration_read_failures", Columns: []string{"migration_id", "title_kind", "tmdb_id", "state", "revision"}},
	{Name: "seerr_migration_steps", Columns: []string{"migration_id", "step", "message"}},
	{Name: "seerr_imported_titles", Columns: []string{"instance_id", "tmdb_id", "title_id"}},
	{Name: "seerr_request_imports", Columns: []string{"instance_id", "source_request_id", "interest_id", "route_state", "route_digest"}},
	{Name: "seerr_migration_created", Columns: []string{"migration_id", "source_user_id", "profile_id"}},
	{Name: "seerr_migration_activations", Columns: []string{"account_id", "profile_id", "instance_id", "source_user_id", "sentinel"}},
	{Name: "seerr_migration_reviewed_people", Columns: []string{"migration_id", "profile_id", "seerr_basis"}},
	{Name: "seerr_migration_reviewed_targets", Columns: []string{"migration_id", "source_user_id", "target_basis"}},
	{Name: "request_import_holds", Columns: []string{"interest_id", "requested_at", "allowed_at"}},
	{Name: "external_identities", Columns: []string{"source", "server_id", "kind", "external_id", "native_id"}},
}

func (h *seerrRoutes) migrationRoutes() []api.Route {
	base := api.Route{Group: SeerrGroup, Method: "*", Path: seerrPath, Tables: seerrMigrationTables,
		NotReady: "Seerr migration awaits independent review", Handle: h.migrationStatusRoute}
	start := base
	start.Path = seerrMigrationPath
	start.Handle = h.migrationStartRoute
	nested := base
	nested.Path = seerrMigrationPath + "/...rest"
	nested.Handle = h.migrationDispatch
	list := base
	list.Method, list.Path, list.Handle = http.MethodGet, seerrPath+"/holds", h.source.acquisition.listHolds
	allow := base
	allow.Method, allow.Path, allow.Handle = http.MethodPost, seerrPath+"/holds/:interest/allow", h.source.acquisition.allowHold
	fallback := base
	fallback.Path = seerrPath + "/...rest"
	return []api.Route{base, start, nested, list, allow, fallback}
}

func (h *seerrRoutes) migrationStatusRoute(r *api.Request) (api.Response, error) {
	if err := countSeerr(r); err != nil {
		return api.Response{}, err
	}
	if r.HTTP.Method == http.MethodGet && r.Param("rest") == "" {
		return h.migrationStatus(r)
	}
	return api.Response{}, api.Fail(404, "Unknown endpoint.")
}

func (h *seerrRoutes) migrationStartRoute(r *api.Request) (api.Response, error) {
	if err := countSeerr(r); err != nil {
		return api.Response{}, err
	}
	if r.HTTP.Method != http.MethodPost {
		return api.Response{}, api.Fail(404, "Unknown endpoint.")
	}
	if _, err := seerrBody(r); err != nil {
		return api.Response{}, err
	}
	return h.startMigration(r)
}

func (h *seerrRoutes) migrationDispatch(r *api.Request) (api.Response, error) {
	if err := countSeerr(r); err != nil {
		return api.Response{}, err
	}
	parts := strings.Split(r.Param("rest"), "/")
	id := parts[0]
	switch r.HTTP.Method {
	case http.MethodGet:
		if len(parts) == 1 {
			return h.migrationViewResponse(r, id, 200)
		}
		if len(parts) == 2 && parts[1] == "requests" {
			return h.migrationRequests(r, id)
		}
		if len(parts) == 2 && parts[1] == "report" {
			return h.migrationReport(r, id)
		}
	case http.MethodPost:
		if len(parts) == 2 {
			switch parts[1] {
			case "steps":
				return h.migrationStep(r, id)
			case "cancel":
				return h.cancelMigration(r, id)
			case "confirm":
				return h.confirmMigration(r, id)
			}
		}
		if len(parts) == 3 && parts[1] == "users" {
			return h.decideMigrationPerson(r, id, parts[2])
		}
		if len(parts) == 5 && parts[1] == "titles" && parts[4] == "unavailable" {
			return h.excludeMigrationTitle(r, id, parts[2], parts[3])
		}
	}
	return api.Response{}, api.Fail(404, "Unknown endpoint.")
}

type seerrMigrationCursor struct {
	Phase    string `json:"phase"`
	Skip     int    `json:"skip"`
	Total    *int   `json:"total"`
	Restarts int    `json:"restarts"`
}

func seerrMigrationCursorOf(m media.Row) (seerrMigrationCursor, error) {
	var cursor seerrMigrationCursor
	err := json.Unmarshal([]byte(scanText(m, "cursor")), &cursor)
	return cursor, err
}

func seerrMigrationRow(s *api.Scope, id string) (media.Row, error) {
	if !jobID.MatchString(id) {
		return nil, api.Fail(404, watchNoMove)
	}
	row, err := firstRow(s, "SELECT * FROM seerr_migrations WHERE id=?", id)
	if row == nil && err == nil {
		return nil, api.Fail(404, watchNoMove)
	}
	return row, err
}

func seerrMigrationPeople(s *api.Scope, m media.Row) ([]media.Row, error) {
	return scanAll(s, "SELECT * FROM seerr_migration_users WHERE migration_id=? ORDER BY CAST(source_user_id AS INTEGER)", m["id"].JS())
}

func seerrMigrationRequestRows(s *api.Scope, m media.Row, only []string) ([]media.Row, error) {
	query := "SELECT * FROM seerr_migration_requests WHERE migration_id=?"
	args := []any{m["id"].JS()}
	if only != nil {
		query += " AND source_request_id IN (SELECT value FROM json_each(?))"
		args = append(args, seerrJSON(only))
	}
	return scanAll(s, query+" ORDER BY position,source_request_id", args...)
}

func (h *seerrRoutes) migrationScope(m media.Row) seerrIdentityScope {
	instance := scanText(m, "instance_id")
	_, config := arrSeerrConfiguration(h.source.env.SeerrImport)
	if config.instance == instance {
		return seerrScopeOf(config)
	}
	return seerrIdentityScope{instance: instance}
}

func seerrConfigMatches(m media.Row, config arrSeerrConfig) bool {
	return scanText(m, "instance_id") == config.instance && scanText(m, "config_revision") == config.revision
}

func (h *seerrRoutes) readyMigration(r *api.Request, m media.Row) (arrSeerrConfig, error) {
	config, err := h.readyWatch()
	if err == nil && m != nil && !seerrConfigMatches(m, config) {
		err = h.markMigrationStale(r, m)
	}
	return config, err
}

func (h *seerrRoutes) markMigrationStale(r *api.Request, m media.Row) error {
	if err := r.Write(func(w *api.Writing) error {
		if err := metadataAdministrator(&w.Scope); err != nil {
			return err
		}
		_, err := w.Exec("UPDATE seerr_migrations SET state='stale',active=NULL,problem=?,updated_at=? WHERE id=? AND active=1",
			watchStale, w.Now(), m["id"].JS())
		return err
	}); err != nil {
		return err
	}
	return api.Fail(409, watchStale)
}

func (h *seerrRoutes) pinMigration(r *api.Request, m media.Row, config arrSeerrConfig) (string, error) {
	instance, name, err := h.source.sourceSeerrInstance(r.Context(), config)
	if err != nil {
		return "", err
	}
	if instance == config.instance {
		return name, nil
	}
	if m != nil {
		return "", h.markMigrationStale(r, m)
	}
	return "", api.Fail(409, "The Seerr server answering is not the configured Seerr instance.")
}

func seerrCheckActive(s *api.Scope) error {
	found, err := present(s.QueryRow("SELECT 1 FROM seerr_migrations WHERE active=1"))
	if err == nil && found {
		return api.Fail(409, seerrMigrationAlreadyActive)
	}
	return err
}

func (h *seerrRoutes) startMigration(r *api.Request) (api.Response, error) {
	if err := r.Read(metadataAdministrator); err != nil {
		return api.Response{}, err
	}
	config, err := h.readyMigration(r, nil)
	if err != nil {
		return api.Response{}, err
	}
	if err := r.Read(seerrCheckActive); err != nil {
		return api.Response{}, err
	}
	name, err := h.pinMigration(r, nil, config)
	if err != nil {
		return api.Response{}, err
	}
	id := randomID()
	err = r.Write(func(w *api.Writing) error {
		if err := metadataAdministrator(&w.Scope); err != nil {
			return err
		}
		if err := seerrCheckActive(&w.Scope); err != nil {
			return err
		}
		now := w.Now()
		_, err := w.Exec(`INSERT INTO seerr_migrations(id,state,active,instance_id,config_revision,server_name,step,cursor,created_by,created_at,updated_at)
			VALUES (?,'reading',1,?,?,?,0,?,?,?,?)`, id, config.instance, config.revision, name,
			seerrJSON(seerrMigrationCursor{Phase: "users"}), w.Profile.ID, now, now)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return h.migrationViewResponse(r, id, 201)
}

type seerrPreparedStep struct {
	message string
	commit  func(*api.Writing, media.Row) (seerrMigrationCursor, string, error)
}

func (h *seerrRoutes) migrationStep(r *api.Request, id string) (api.Response, error) {
	step, err := readWatchStep(r)
	if err != nil {
		return api.Response{}, err
	}
	m, duplicate, message, err := readMigrationStep(r, id, step)
	if err != nil {
		return api.Response{}, err
	}
	if duplicate {
		return h.migrationStepResponse(r, id, step, true, message)
	}
	release, err := lockSeerrMove(&h.migrationRunning, id)
	if err != nil {
		return api.Response{}, err
	}
	defer release()
	config, err := h.readyMigration(r, m)
	if err != nil {
		return api.Response{}, err
	}
	if _, err := h.pinMigration(r, m, config); err != nil {
		return api.Response{}, err
	}
	cursor, err := seerrMigrationCursorOf(m)
	if err != nil {
		return api.Response{}, err
	}
	prepared, err := h.prepareMigrationStep(r, m, cursor, config)
	if err != nil {
		return api.Response{}, err
	}
	err = r.Write(func(w *api.Writing) error {
		if err := metadataAdministrator(&w.Scope); err != nil {
			return err
		}
		current, err := seerrMigrationRow(&w.Scope, id)
		if err != nil {
			return err
		}
		state := scanText(current, "state")
		if state != scanText(m, "state") || scanInt(current, "step") != step-1 || !current["active"].Truthy() {
			return api.Fail(409, watchMoved)
		}
		if !seerrConfigMatches(current, config) {
			return api.Fail(409, watchStale)
		}
		next, change, err := prepared.commit(w, current)
		if err != nil {
			return err
		}
		if change != "" {
			state = change
		}
		now := w.Now()
		var active, problem, completed any = 1, nil, nil
		switch state {
		case "stale":
			active, problem = nil, seerrChurn
		case "completed":
			active, completed = nil, now
		}
		if _, err = w.Exec(`UPDATE seerr_migrations SET step=?,cursor=?,state=?,active=?,problem=?,updated_at=?,completed_at=? WHERE id=?`,
			step, seerrJSON(next), state, active, problem, now, completed, id); err != nil {
			return err
		}
		_, err = w.Exec("INSERT INTO seerr_migration_steps (migration_id,step,message,created_at) VALUES (?,?,?,?)", id, step, prepared.message, now)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return h.migrationStepResponse(r, id, step, false, prepared.message)
}

func readMigrationStep(r *api.Request, id string, step int) (m media.Row, duplicate bool, message string, err error) {
	err = r.Read(func(s *api.Scope) error {
		if err := metadataAdministrator(s); err != nil {
			return err
		}
		var err error
		m, err = seerrMigrationRow(s, id)
		if err != nil {
			return err
		}
		current := scanInt(m, "step")
		if step == current {
			duplicate = true
			row, err := firstRow(s, "SELECT message FROM seerr_migration_steps WHERE migration_id=? AND step=?", id, step)
			message = scanText(row, "message")
			return err
		}
		if step != current+1 {
			return api.Fail(409, watchMoved)
		}
		state := scanText(m, "state")
		if state != "reading" && state != "applying" {
			return api.Fail(409, watchNoWork)
		}
		return nil
	})
	return
}

func (h *seerrRoutes) prepareMigrationStep(r *api.Request, m media.Row, c seerrMigrationCursor, config arrSeerrConfig) (seerrPreparedStep, error) {
	switch c.Phase {
	case "users":
		return h.readMigrationPeople(r, m, c, config)
	case "requests":
		return h.readMigrationRequests(r, m, c, config)
	case "titles":
		return h.readMigrationTitles(r, m, c, config)
	case "people":
		return seerrPreparedStep{"Linked the chosen Seerr people to their Lantern profiles.", func(w *api.Writing, m media.Row) (seerrMigrationCursor, string, error) {
			c.Phase = "apply"
			return c, "", bindSeerrPeople(w, m, seerrScopeOf(config))
		}}, nil
	case "apply":
		return h.applyMigrationRequests(r, m, c, config)
	default:
		return seerrPreparedStep{}, api.Fail(409, watchNoWork)
	}
}

func (h *seerrRoutes) migrationStepResponse(r *api.Request, id string, step int, duplicate bool, message string) (api.Response, error) {
	view, err := h.readMigrationView(r, id)
	return seerrResponse(200, seerrObject("step", step, "duplicate", duplicate, "message", message, "migration", view)), err
}

func (h *seerrRoutes) decideMigrationPerson(r *api.Request, id, user string) (api.Response, error) {
	decision, err := seerrDecisionInput(r)
	if err != nil {
		return api.Response{}, err
	}
	if !seerrSourceID.MatchString(user) {
		return api.Response{}, api.Fail(404, seerrPersonMissing)
	}
	config, err := h.readyWatch()
	var stale media.Row
	writeErr := r.Write(func(w *api.Writing) error {
		if err := metadataAdministrator(&w.Scope); err != nil {
			return err
		}
		m, readErr := seerrMigrationRow(&w.Scope, id)
		if readErr != nil {
			return readErr
		}
		if scanText(m, "state") != "review" {
			return api.Fail(409, "People can be chosen only while reviewing.")
		}
		if err != nil {
			return err
		}
		if !seerrConfigMatches(m, config) {
			stale = m
			return api.Fail(409, watchStale)
		}
		people, err := seerrMigrationPeople(&w.Scope, m)
		if err != nil {
			return err
		}
		i := slices.IndexFunc(people, func(p media.Row) bool { return scanText(p, "source_user_id") == user })
		if i < 0 {
			return api.Fail(404, seerrPersonMissing)
		}
		problem, err := seerrDecisionProblem(&w.Scope, seerrScopeOf(config), people, people[i], decision)
		if err != nil {
			return err
		}
		if problem != "" {
			return api.Fail(409, problem)
		}
		if _, err := w.Exec("UPDATE seerr_migration_users SET decision=? WHERE migration_id=? AND source_user_id=?",
			seerrJSON(decision.object()), id, user); err != nil {
			return err
		}
		_, err = w.Exec("UPDATE seerr_migrations SET updated_at=? WHERE id=?", w.Now(), id)
		return err
	})
	if stale != nil {
		return api.Response{}, h.markMigrationStale(r, stale)
	}
	if writeErr != nil {
		return api.Response{}, writeErr
	}
	return h.migrationViewResponse(r, id, 200)
}

func (h *seerrRoutes) cancelMigration(r *api.Request, id string) (api.Response, error) {
	if _, err := seerrBody(r); err != nil {
		return api.Response{}, err
	}
	err := r.Write(func(w *api.Writing) error {
		if err := metadataAdministrator(&w.Scope); err != nil {
			return err
		}
		m, err := seerrMigrationRow(&w.Scope, id)
		if err != nil {
			return err
		}
		if !slices.Contains([]string{"reading", "review", "applying"}, scanText(m, "state")) {
			return api.Fail(409, "This move has already finished.")
		}
		if _, running := h.migrationRunning.Load(id); running {
			return api.Fail(409, "A step of this move is running. Wait for it to finish.")
		}
		now := w.Now()
		if _, err := w.Exec("UPDATE seerr_migrations SET state='cancelled',active=NULL,updated_at=? WHERE id=?", now, id); err != nil {
			return err
		}
		_, err = w.Exec("UPDATE seerr_migration_requests SET outcome='not-applied',applied_at=? WHERE migration_id=? AND outcome='import' AND applied_at IS NULL", now, id)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return h.migrationViewResponse(r, id, 200)
}
