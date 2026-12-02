package routes

import (
	"encoding/json"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/store"
)

const SeerrGroup = "seerr-migration"
const seerrPath = "manage/seerr-migration"
const seerrWatchPath = seerrPath + "/watchlists"

const watchNoMove = "This move is not available."
const watchMoved = "Another step ran first. Refresh to see where the move is."
const watchRunning = "A step of this move is already running. Wait for it to finish."
const watchAlreadyActive = "A watchlist move from Seerr is already in progress. Continue or cancel it first."
const watchStale = "The Seerr connection or the Seerr server answering changed. This move cannot continue; start a new one."
const watchCountryChanged = "The classification country changed since this move started. This move cannot continue; start a new one."
const watchNoWork = "This move has nothing left to run."

var seerrWatchTables = []store.Table{
	{Name: "seerr_watchlist_moves", Columns: []string{"id", "active", "state", "step", "cursor", "create_titles", "country"}},
	{Name: "seerr_watchlist_people", Columns: []string{"move_id", "source_user_id", "verified", "reviewed_facts"}},
	{Name: "seerr_watchlist_steps", Columns: []string{"move_id", "step", "message"}},
	{Name: "seerr_watchlist_items", Columns: []string{"move_id", "source_user_id", "kind", "tmdb_id", "reviewed_outcome"}},
	{Name: "seerr_watchlist_verify", Columns: []string{"move_id", "source_user_id", "kind", "tmdb_id"}},
	{Name: "seerr_watchlist_titles", Columns: []string{"move_id", "kind", "tmdb_id", "state", "revision"}},
	{Name: "seerr_watchlist_creation_events", Columns: []string{"instance_id", "move_id", "title_id", "fingerprint"}},
	{Name: "seerr_watch_later_ownership", Columns: []string{"instance_id", "source_user_id", "profile_id", "title_id", "claim_seq", "claim_basis"}},
	{Name: "watch_later_native_events", Columns: []string{"seq", "profile_id", "title_id"}},
}

type seerrRoutes struct {
	source           *arrRoutes
	country          string
	watchRunning     sync.Map
	migrationRunning sync.Map
}

func newSeerrRoutes(source *arrRoutes) *seerrRoutes {
	country := os.Getenv("LANTERN_METADATA_COUNTRY")
	if country == "" {
		country = "PT"
	}
	return &seerrRoutes{source: source, country: country}
}

func (h *seerrRoutes) watchRoutes() []api.Route {
	base := api.Route{Group: SeerrGroup, Method: "*", Path: seerrWatchPath,
		NotReady: "Seerr migration awaits independent review", Tables: seerrWatchTables, Handle: func(r *api.Request) (api.Response, error) { return h.watchRoute(r, false) }}
	child := base
	child.Path = seerrWatchPath + "/...rest"
	child.Handle = func(r *api.Request) (api.Response, error) { return h.watchRoute(r, true) }
	return []api.Route{base, child}
}

func countSeerr(r *api.Request) error {
	if r.HTTP.Method == http.MethodGet {
		return r.RateLimit("seerr-migration:read:"+r.Device, 240)
	}
	return r.RateLimit("seerr-migration:write:"+r.Device, 600)
}

func seerrResponse(status int, body any) api.Response {
	return api.Response{Status: status, Body: body, CacheControl: "private, no-store"}
}

func seerrBody(r *api.Request, fields ...api.Field) (*jsjson.Object, error) {
	input, err := r.ReadJSON()
	if err != nil {
		return nil, err
	}
	return api.StrictShape(input, fields...)
}

func (h *seerrRoutes) watchRoute(r *api.Request, nested bool) (api.Response, error) {
	if err := countSeerr(r); err != nil {
		return api.Response{}, err
	}
	rest := r.Param("rest")
	parts := strings.Split(rest, "/")
	switch r.HTTP.Method {
	case http.MethodGet:
		if rest == "" && !nested {
			return h.watchStatus(r)
		}
		if len(parts) == 1 {
			return h.watchViewResponse(r, rest, 200)
		}
		if len(parts) == 2 && parts[1] == "items" {
			return h.watchItems(r, parts[0])
		}
	case http.MethodPost:
		if rest == "" && !nested {
			body, err := seerrBody(r, arrOptional("createTitles", api.Boolean()))
			if err != nil {
				return api.Response{}, err
			}
			return h.startWatch(r, arrFlag(body, "createTitles"))
		}
		if len(parts) == 2 {
			switch parts[1] {
			case "steps":
				return h.watchStep(r, parts[0])
			case "confirm":
				return h.confirmWatch(r, parts[0])
			case "cancel":
				return h.cancelWatch(r, parts[0])
			}
		}
		if len(parts) == 5 && parts[1] == "titles" && parts[4] == "leave-out" {
			return h.leaveOutWatchTitle(r, parts[0], parts[2], parts[3])
		}
	}
	return api.Response{}, api.Fail(404, "Unknown endpoint.")
}

type watchCursor struct {
	Phase string `json:"phase"`
	Index int    `json:"index"`
	Page  int    `json:"page"`
	Pass  int    `json:"pass,omitempty"`
}

func (c watchCursor) json() string {
	value := seerrObject("phase", c.Phase, "index", c.Index, "page", c.Page)
	if c.Pass != 0 {
		value.Set("pass", c.Pass)
	}
	return seerrJSON(value)
}

func watchCursorAt(phase string, index int) watchCursor {
	return watchCursor{Phase: phase, Index: index, Page: 1}
}

func watchCursorOf(move media.Row) (watchCursor, error) {
	var cursor watchCursor
	err := json.Unmarshal([]byte(scanText(move, "cursor")), &cursor)
	return cursor, err
}

func seerrJSON(value any) string {
	data, err := jsjson.Marshal(value)
	if err != nil {
		panic(err)
	}
	return string(data)
}

func watchMove(s *api.Scope, id string) (media.Row, error) {
	if !jobID.MatchString(id) {
		return nil, api.Fail(404, watchNoMove)
	}
	move, err := firstRow(s, "SELECT * FROM seerr_watchlist_moves WHERE id=?", id)
	if err == nil && move == nil {
		return nil, api.Fail(404, watchNoMove)
	}
	return move, err
}

func (h *seerrRoutes) readyWatch() (arrSeerrConfig, error) {
	status, config := arrSeerrConfiguration(h.source.env.SeerrImport)
	switch status.State {
	case "ready":
		return config, nil
	case "invalid":
		message, _ := status.Problem.Get()
		return config, api.Fail(409, message)
	default:
		return config, api.Fail(409, "Connect Lantern to Seerr first (server settings), then restart Lantern.")
	}
}

func creatingWatchTitle(move media.Row) bool { return scanInt(move, "create_titles") == 1 }

func (h *seerrRoutes) watchConfigProblem(move media.Row, config arrSeerrConfig) string {
	if scanText(move, "config_revision") != config.revision || scanText(move, "instance_id") != config.instance {
		return watchStale
	}
	if creatingWatchTitle(move) && scanText(move, "country") != h.country {
		return watchCountryChanged
	}
	return ""
}

func staleWatch(r *api.Request, move media.Row, problem string) error {
	if move != nil {
		if err := r.Write(func(w *api.Writing) error {
			if err := metadataAdministrator(&w.Scope); err != nil {
				return err
			}
			_, err := w.Exec("UPDATE seerr_watchlist_moves SET state='stale',active=NULL,problem=?,updated_at=? WHERE id=? AND active=1",
				problem, w.Now(), move["id"].JS())
			return err
		}); err != nil {
			return err
		}
	}
	return api.Fail(409, problem)
}

func (h *seerrRoutes) pinWatch(r *api.Request, move media.Row, config arrSeerrConfig) (string, error) {
	instance, name, err := h.source.sourceSeerrInstance(r.Context(), config)
	if err != nil {
		return "", err
	}
	if instance != config.instance {
		if move == nil {
			return "", api.Fail(409, "The Seerr server answering is not the configured Seerr instance.")
		}
		return "", staleWatch(r, move, watchStale)
	}
	return name, nil
}

func (h *seerrRoutes) startWatch(r *api.Request, create bool) (api.Response, error) {
	config, err := h.watchStartConfig(r)
	if err != nil {
		return api.Response{}, err
	}
	name, err := h.pinWatch(r, nil, config)
	if err != nil {
		return api.Response{}, err
	}
	id := randomID()
	err = r.Write(func(w *api.Writing) error {
		if err := metadataAdministrator(&w.Scope); err != nil {
			return err
		}
		active, err := present(w.QueryRow("SELECT 1 FROM seerr_watchlist_moves WHERE active=1"))
		if err != nil {
			return err
		}
		if active {
			return api.Fail(409, watchAlreadyActive)
		}
		people, err := watchLinkedPeople(&w.Scope, config.instance)
		if err != nil {
			return err
		}
		if len(people) > 200 {
			return api.Fail(409, "More than 200 Seerr people are linked; Lantern can’t read them in one move.")
		}
		var country any
		if create {
			country = h.country
		}
		now := w.Now()
		if _, err := w.Exec(`INSERT INTO seerr_watchlist_moves
		  (id,state,active,instance_id,config_revision,server_name,step,cursor,created_by,created_at,updated_at,create_titles,country)
		  VALUES (?,'reading',1,?,?,?,0,?,?,?,?,?,?)`, id, config.instance, config.revision, name,
			watchCursorAt("read", 0).json(), w.Profile.ID, now, now, flag(create), country); err != nil {
			return err
		}
		for position, p := range people {
			if _, err := w.Exec(`INSERT INTO seerr_watchlist_people
			  (move_id,source_user_id,profile_id,position,state) VALUES (?,?,?,?,'pending')`,
				id, p["external_id"].JS(), p["native_id"].JS(), position); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	return h.watchViewResponse(r, id, 201)
}

func (h *seerrRoutes) watchStartConfig(r *api.Request) (arrSeerrConfig, error) {
	var config arrSeerrConfig
	err := r.Read(func(s *api.Scope) error {
		if err := metadataAdministrator(s); err != nil {
			return err
		}
		var err error
		config, err = h.readyWatch()
		if err != nil {
			return err
		}
		active, err := present(s.QueryRow("SELECT 1 FROM seerr_watchlist_moves WHERE active=1"))
		if err == nil && active {
			return api.Fail(409, watchAlreadyActive)
		}
		return err
	})
	return config, err
}

func watchLinkedPeople(s *api.Scope, instance string) ([]media.Row, error) {
	exists, err := tablePresent(s, "external_identities")
	if err != nil || !exists {
		return nil, err
	}
	return scanAll(s, `SELECT external_id,native_id FROM external_identities
		WHERE source='seerr' AND server_id=? AND kind='user' ORDER BY CAST(external_id AS INTEGER)`, instance)
}

func watchPeople(s *api.Scope, move media.Row) ([]media.Row, error) {
	return scanAll(s, "SELECT * FROM seerr_watchlist_people WHERE move_id=? ORDER BY position", move["id"].JS())
}

func watchPersonProfile(s *api.Scope, move, person media.Row) (api.Profile, bool, error) {
	linked, err := present(s.QueryRow(`SELECT 1 FROM external_identities
		WHERE source='seerr' AND server_id=? AND kind='user' AND external_id=? AND native_id=?`,
		move["instance_id"].JS(), person["source_user_id"].JS(), person["profile_id"].JS()))
	if err != nil || !linked {
		return api.Profile{}, false, err
	}
	return s.LiveProfile(scanText(person, "profile_id"))
}

func watchOwned(s *api.Scope, move, person media.Row) ([]media.Row, error) {
	return scanAll(s, `SELECT * FROM seerr_watch_later_ownership
		WHERE instance_id=? AND source_user_id=? AND profile_id=? AND state='owned' ORDER BY kind,tmdb_id`,
		move["instance_id"].JS(), person["source_user_id"].JS(), person["profile_id"].JS())
}

func watchCurrentTitle(s *api.Scope, id string) (string, error) {
	exists, err := tablePresent(s, "title_redirects")
	if err != nil || !exists {
		return id, err
	}
	row, err := firstRow(s, "SELECT title_id FROM title_redirects WHERE old_id=?", id)
	if row != nil {
		id = scanText(row, "title_id")
	}
	return id, err
}

func watchValue(r *api.Request, key string, fallback string) string {
	if value, ok := r.SearchParam(key); ok {
		return value
	}
	return fallback
}

func watchItemKey(kind string, id int) string {
	return kind + ":" + strconv.Itoa(id)
}
