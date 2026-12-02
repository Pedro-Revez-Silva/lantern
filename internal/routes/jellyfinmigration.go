package routes

import (
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"sync"

	"lantern/internal/api"
	"lantern/internal/identityprovider"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/nodepath"
)

const (
	jellyfinMigrationGroup = "jellyfin-migration"
	jellyfinMigrationPath  = "manage/jellyfin-migration"
	migrationStale         = "The Jellyfin connection, its library mappings or its server changed. This migration cannot continue; start a new one."
	migrationStepMoved     = "Another step ran first. Refresh to see where the migration is."
	migrationAlreadyActive = "A migration is already in progress. Continue or cancel it first."
	migrationNotRunning    = "This migration is no longer running."
	migrationNotReview     = "This migration is not waiting for review."
)

var jellyfinMigrationRoute = regexp.MustCompile(`^manage/jellyfin-migration(?:/migrations(?:/([a-f0-9]{32})(?:/(steps|confirm|cancel|options|items|report|attachments|attachments/preview|users/([a-f0-9]{32})))?)?|/activations/([a-f0-9]{32})/revoke)?$`)

type jellyfinMigration struct {
	scanner *libraryScanner
	oidc    *identityprovider.Config
	source  jellyfinMetadataOptions
	media   media.Options
	country string
	running sync.Map
}

func (h *jellyfinMigration) routes(withheld string) []api.Route {
	base := api.Route{
		Group: jellyfinMigrationGroup, Method: "*", Path: jellyfinMigrationPath,
		NotReady: "Jellyfin migration awaits review", Withheld: withheld, Handle: h.handle,
	}
	prefix := base
	prefix.Path += "/...migration"
	return []api.Route{base, prefix}
}

func (h *jellyfinMigration) handle(r *api.Request) (api.Response, error) {
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	method := r.HTTP.Method
	class, limit := "write", 600
	if method == http.MethodGet {
		class, limit = "read", 240
	}
	if err := r.RateLimit(jellyfinMigrationGroup+":"+class+":"+r.Device, limit); err != nil {
		return api.Response{}, err
	}
	match := jellyfinMigrationRoute.FindStringSubmatch(path)
	if match == nil {
		return api.Response{}, api.Fail(404, "Unknown endpoint.")
	}
	id, action, ref, activation := match[1], match[2], match[3], match[4]
	read := path == jellyfinMigrationPath || id != "" && (action == "" || action == "items" || action == "report")
	expected := http.MethodPost
	if read {
		expected = http.MethodGet
	}
	if method != expected {
		return api.Response{}, api.Fail(405, "Use "+expected+".")
	}
	var raw any
	if !read {
		var err error
		raw, err = r.ReadJSON()
		if err != nil {
			return api.Response{}, err
		}
	}
	var answer any
	status := http.StatusOK
	var err error
	switch {
	case activation != "":
		answer, err = h.revoke(r, activation)
	case id == "" && read:
		err = h.read(r, func(s *api.Scope) error { answer, err = h.status(s); return err })
	case id == "":
		status = http.StatusCreated
		answer, err = h.start(r, raw)
	case action == "items":
		err = h.read(r, func(s *api.Scope) error { answer, err = h.items(s, id, r.SearchPairs()); return err })
	case action == "report":
		err = h.read(r, func(s *api.Scope) error { answer, err = h.report(s, id); return err })
	case action == "":
		answer, err = h.readView(r, id)
	case action == "steps":
		answer, err = h.step(r, id, raw)
	case action == "cancel":
		answer, err = h.cancel(r, id)
	case action == "options":
		answer, err = h.chooseOptions(r, id, raw)
	case ref != "":
		answer, err = h.chooseUser(r, id, ref, raw)
	case action == "confirm":
		answer, err = h.confirm(r, id, raw)
	default:
		answer, err = h.attachment(r, id, action == "attachments", raw)
	}
	return api.Response{Status: status, Body: answer, CacheControl: "private, no-store"}, err
}

func (h *jellyfinMigration) read(r *api.Request, work func(*api.Scope) error) error {
	return r.Read(func(s *api.Scope) error {
		if err := metadataAdministrator(s); err != nil {
			return err
		}
		return work(s)
	})
}

func (h *jellyfinMigration) write(r *api.Request, work func(*api.Writing) error) error {
	return r.Write(func(w *api.Writing) error {
		if err := metadataAdministrator(&w.Scope); err != nil {
			return err
		}
		return work(w)
	})
}

func migrationStoredRow(q recordingQueries, id string) (media.Row, error) {
	row, err := migrationFirstRow(q, "SELECT * FROM jellyfin_migrations WHERE id=?", id)
	if err == nil && row == nil {
		return nil, api.Fail(404, "This migration is not available.")
	}
	return row, err
}

func migrationJSON(value any) (string, error) {
	body, err := jsjson.Marshal(value)
	return string(body), err
}

func (h *jellyfinMigration) configuration(q media.DB) (jellyfinMetadataConfig, error) {
	if !h.source.configured() {
		return jellyfinMetadataConfig{}, api.Fail(409, "Connect Lantern to Jellyfin first (operator settings), then restart Lantern.")
	}
	c, err := h.source.configuration(q, h.media)
	if err != nil {
		return c, api.Fail(409, sourceMessage(err, jellyfinMetadataUnreachable))
	}
	return c, nil
}

func (h *jellyfinMigration) markStale(r *api.Request, id string) error {
	if err := h.write(r, func(w *api.Writing) error {
		_, err := w.Exec("UPDATE jellyfin_migrations SET state='stale',active=NULL,problem=?,updated_at=? WHERE id=? AND active=1",
			migrationStale, w.Now(), id)
		return err
	}); err != nil {
		return err
	}
	return api.Fail(409, migrationStale)
}

func (h *jellyfinMigration) pin(r *api.Request, config jellyfinMetadataConfig, row media.Row) error {
	server, err := config.server(r.Context())
	if err != nil {
		return err
	}
	if server.id != scanText(row, "server_id") {
		return h.markStale(r, scanText(row, "id"))
	}
	return nil
}

func (h *jellyfinMigration) readView(r *api.Request, id string) (any, error) {
	var out any
	err := h.read(r, func(s *api.Scope) error {
		row, err := migrationStoredRow(s, id)
		if err != nil {
			return err
		}
		out, err = h.view(s, row)
		return err
	})
	return out, err
}

var migrationStartFields = []api.Field{
	{Name: "libraries", Check: checkedArray(16, api.Text(api.Length(1, 64)))},
	{Name: "classification", Check: api.Boolean(), Optional: true},
}

type jellyfinMigrationOptions struct {
	Details            bool                  `json:"details"`
	Artwork            bool                  `json:"artwork"`
	People             bool                  `json:"people"`
	ProviderIDs        bool                  `json:"providerIds"`
	Subtitles          bool                  `json:"subtitles"`
	Viewing            bool                  `json:"viewing"`
	Favourites         bool                  `json:"favourites"`
	ReplaceOlderNative bool                  `json:"replaceOlderNative"`
	Classification     bool                  `json:"classification"`
	Likes              jsjson.Optional[bool] `json:"likes"`
}

func (o jellyfinMigrationOptions) likes() bool {
	yes, _ := o.Likes.Get()
	return yes
}

func migrationStoredOptions(row media.Row) (jellyfinMigrationOptions, error) {
	raw, err := jsjson.Parse(scanText(row, "options"))
	if err != nil {
		return jellyfinMigrationOptions{}, err
	}
	out := jellyfinMigrationOptions{
		Details: true, Artwork: true, People: true, ProviderIDs: true, Subtitles: true, Viewing: true, Favourites: true,
	}
	for _, entry := range []struct {
		name string
		dest *bool
	}{
		{"details", &out.Details}, {"artwork", &out.Artwork}, {"people", &out.People}, {"providerIds", &out.ProviderIDs},
		{"subtitles", &out.Subtitles}, {"viewing", &out.Viewing}, {"favourites", &out.Favourites},
		{"replaceOlderNative", &out.ReplaceOlderNative}, {"classification", &out.Classification},
	} {
		if choice, ok := metadataField(raw, entry.name).(bool); ok {
			*entry.dest = choice
		}
	}
	if likes, ok := metadataField(raw, "likes").(bool); ok {
		out.Likes = jsjson.Some(likes)
	}
	return out, nil
}

func migrationSourceMapping(config jellyfinMetadataConfig, id string) (jellyfinMetadataMapping, bool) {
	for _, m := range config.mappings {
		if m.library.ID == id {
			return m, true
		}
	}
	return jellyfinMetadataMapping{}, false
}

func (h *jellyfinMigration) start(r *api.Request, raw any) (any, error) {
	var conf jellyfinMetadataConfig
	var libraries []string
	var options jellyfinMigrationOptions
	err := h.read(r, func(s *api.Scope) error {
		input, err := api.StrictShape(raw, migrationStartFields...)
		if err != nil {
			return err
		}
		picked, _ := input.Get("libraries")
		entries, err := migrationStringValues(picked)
		if err != nil || len(entries) == 0 {
			return api.Fail(400, api.MessageInvalidFields)
		}
		for _, id := range entries {
			if !slices.Contains(libraries, id) {
				libraries = append(libraries, id)
			}
		}
		conf, err = h.configuration(s)
		if err != nil {
			return err
		}
		for _, id := range libraries {
			mapping, ok := migrationSourceMapping(conf, id)
			if !ok {
				return api.Fail(400, "Choose libraries that are mapped to Jellyfin.")
			}
			if !mapping.online {
				return api.Fail(409, fmt.Sprintf("The %s library is offline. Nothing was started.", mapping.library.Name))
			}
		}
		active, err := sourceRowExists(s, "SELECT 1 FROM jellyfin_migrations WHERE active=1")
		if err != nil {
			return err
		}
		if active {
			return api.Fail(409, migrationAlreadyActive)
		}
		options = jellyfinMigrationOptions{
			Details: true, Artwork: true, People: true, ProviderIDs: true, Subtitles: true, Viewing: true, Favourites: true,
			Classification: migrationFlag(metadataField(input, "classification")),
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	server, err := conf.server(r.Context())
	if err != nil {
		return nil, err
	}
	users, err := conf.migrationUsers(r.Context())
	if err != nil {
		return nil, err
	}
	folders, err := conf.migrationLibraries(r.Context())
	if err != nil {
		return nil, err
	}
	id := randomHex(16)
	librariesJSON, _ := migrationJSON(libraries)
	optionsJSON, _ := migrationJSON(options)
	cursor, _ := migrationJSON(migrationItemCursor{})
	err = h.write(r, func(w *api.Writing) error {
		live, err := h.configuration(&w.Scope)
		if err != nil {
			return err
		}
		if live.revision != conf.revision {
			return api.Fail(409, migrationStale)
		}
		active, err := sourceRowExists(w, "SELECT 1 FROM jellyfin_migrations WHERE active=1")
		if err != nil {
			return err
		}
		if active {
			return api.Fail(409, migrationAlreadyActive)
		}
		start := w.Now()
		if _, err := w.Exec(`INSERT INTO jellyfin_migrations
			(id,profile_id,account_id,config_revision,server_id,server_name,server_version,libraries,options,state,active,phase,step,cursor,created_at,updated_at,likes_read,policy_read)
			VALUES (?,?,?,?,?,?,?,?,?,'inventory',1,'items',0,?,?,?,1,1)`,
			id, w.Profile.ID, w.Profile.AccountID, conf.revision, server.id, server.Name, server.Version, librariesJSON, optionsJSON, cursor, start, start); err != nil {
			return err
		}
		for _, folder := range folders {
			locations, err := migrationJSON(folder.locations)
			if err != nil {
				return err
			}
			if _, err := w.Exec("INSERT INTO jellyfin_migration_libraries (migration_id,library_id,name,locations) VALUES (?,?,?,?)", id, folder.id, folder.name, locations); err != nil {
				return err
			}
		}
		for _, user := range users {
			if err := stageMigrationUser(w, id, server.id, user); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return h.readView(r, id)
}

func migrationStringValues(values any) ([]string, error) {
	switch list := values.(type) {
	case []string:
		return list, nil
	case []any:
		out := make([]string, 0, len(list))
		for _, entry := range list {
			text, ok := entry.(string)
			if !ok {
				return nil, api.ErrUnproven
			}
			out = append(out, text)
		}
		return out, nil
	default:
		return nil, api.ErrUnproven
	}
}

func stageMigrationUser(w *api.Writing, migration, server string, user migrationSourceUser) error {
	choice, err := migrationDefaultDecision(w, server, user.id)
	if err != nil {
		return err
	}
	decision, err := migrationJSON(choice)
	if err != nil {
		return err
	}
	libraries, _ := migrationJSON(user.libraries)
	blocked, _ := migrationJSON(user.blockUnrated)
	unsupported, _ := migrationJSON(slices.DeleteFunc(user.unsupported, func(s string) bool { return s == "playback" }))
	policy, _ := migrationJSON(user.policy)
	_, err = w.Exec(`INSERT INTO jellyfin_migration_users
		(migration_id,ref,source_user_id,name,administrator,disabled,has_password,max_rating,all_libraries,libraries,audio_language,subtitle_language,last_activity_at,decision,
		 max_sub_rating,rating_invalid,block_unrated,policy_known,unsupported_policy,policy_flags)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, migration, migrationUserRef(server, user.id), user.id, user.name,
		flag(user.administrator), flag(user.disabled), flag(user.hasPassword), user.maxRating, flag(user.allLibraries), libraries, user.audioLanguage,
		user.subtitleLanguage, user.lastActivity, decision, user.maxSubRating, flag(user.ratingInvalid), blocked, flag(user.policyKnown), unsupported, policy)
	return err
}

type migrationItemCursor struct {
	Mapping  int64  `json:"m"`
	Type     int64  `json:"t"`
	Start    int64  `json:"start"`
	Total    *int64 `json:"total"`
	Restarts int64  `json:"restarts"`
}

type migrationUserCursor struct {
	User     int64  `json:"u"`
	Start    int64  `json:"start"`
	Total    *int64 `json:"total"`
	Restarts int64  `json:"restarts"`
}

type migrationPrepared struct {
	phase  string
	cursor any
	write  func(*api.Writing) (any, error)
	done   bool
}

type migrationStepResult struct {
	Step      int64 `json:"step"`
	Duplicate bool  `json:"duplicate"`
	Migration any   `json:"migration"`
}

func (h *jellyfinMigration) step(r *api.Request, id string, raw any) (any, error) {
	var row media.Row
	var config jellyfinMetadataConfig
	var requested int64
	var duplicate bool
	err := h.read(r, func(s *api.Scope) error {
		input, err := api.StrictShape(raw, api.Field{Name: "step", Check: api.Integer(1, 10_000_000)})
		if err != nil {
			return err
		}
		v, _ := input.Get("step")
		requested = int64(v.(float64))
		row, err = migrationStoredRow(s, id)
		if err != nil {
			return err
		}
		step := int64(scanInt(row, "step"))
		duplicate = requested == step && row["last_result"].Truthy()
		if duplicate {
			return nil
		}
		if requested != step+1 {
			return api.Fail(409, migrationStepMoved)
		}
		switch scanText(row, "state") {
		case "review":
			return api.Fail(409, "Review and confirm the migration before applying it.")
		case "inventory", "applying":
		default:
			return api.Fail(409, migrationNotRunning)
		}
		config, err = h.configuration(s)
		return err
	})
	if err != nil {
		return nil, err
	}
	if duplicate {
		view, err := h.readView(r, id)
		return migrationStepResult{requested, true, view}, err
	}
	if _, held := h.running.LoadOrStore(id, struct{}{}); held {
		return nil, api.Fail(409, "A migration step is already running. Wait for it to finish.")
	}
	defer h.running.Delete(id)
	if config.revision != scanText(row, "config_revision") {
		return nil, h.markStale(r, id)
	}
	phase := scanText(row, "phase")
	var prep migrationPrepared
	switch phase {
	case "items":
		prep, err = h.inventoryItems(r, config, row)
	case "state":
		prep, err = h.inventoryState(r, config, row)
	case "finalize":
		prep = h.finalize(row)
	default:
		prep, err = h.applyStep(r, config, row)
	}
	if err != nil {
		if problem, ok := err.(*api.Error); ok && problem.Status != 409 {
			if updateErr := h.write(r, func(w *api.Writing) error {
				_, e := w.Exec("UPDATE jellyfin_migrations SET problem=?,updated_at=? WHERE id=? AND active=1", problem.Message, w.Now(), id)
				return e
			}); updateErr != nil {
				return nil, updateErr
			}
		}
		return nil, err
	}
	err = h.write(r, func(w *api.Writing) error {
		live, err := migrationStoredRow(w, id)
		if err != nil {
			return err
		}
		for _, column := range []string{"state", "phase", "step", "cursor"} {
			if live[column].JS() != row[column].JS() {
				if scanText(live, "state") == "cancelled" {
					return api.Fail(409, "This migration was cancelled. Nothing more was changed.")
				}
				return api.Fail(409, migrationStepMoved)
			}
		}
		conf, err := h.configuration(&w.Scope)
		if err != nil {
			return err
		}
		if conf.revision != config.revision {
			return api.Fail(409, migrationStale)
		}
		result, err := prep.write(w)
		if err != nil {
			return err
		}
		written := jsjson.NewObject()
		written.Set("phase", phase)
		if result != nil {
			written.Set("result", result)
		}
		last, err := migrationJSON(written)
		if err != nil {
			return err
		}
		cursor, err := migrationJSON(prep.cursor)
		if err != nil {
			return err
		}
		now := w.Now()
		_, err = w.Exec(`UPDATE jellyfin_migrations SET phase=?,cursor=?,step=step+1,last_result=?,problem=NULL,updated_at=?,
			state=CASE WHEN ? THEN 'completed' ELSE state END, active=CASE WHEN ? THEN NULL ELSE active END,
			completed_at=CASE WHEN ? THEN ? ELSE completed_at END WHERE id=?`, prep.phase, cursor, last, now,
			flag(prep.done), flag(prep.done), flag(prep.done), now, id)
		return err
	})
	if err != nil {
		return nil, err
	}
	view, err := h.readView(r, id)
	return migrationStepResult{requested, false, view}, err
}

func migrationCursorInt(cursor any, key string) int64 {
	value, _ := metadataInt(metadataField(cursor, key), 0, metadataSafeInt)
	return value
}

func migrationItemTypes(kind string) []string {
	switch kind {
	case "movies":
		return []string{"Movie"}
	case "series":
		return []string{"Series", "Episode"}
	default:
		return []string{"Movie", "Series", "Episode"}
	}
}

func (h *jellyfinMigration) inventoryItems(r *api.Request, config jellyfinMetadataConfig, row media.Row) (migrationPrepared, error) {
	var prep migrationPrepared
	raw, err := jsjson.Parse(scanText(row, "cursor"))
	if err != nil {
		return prep, err
	}
	cursor := migrationItemCursor{
		Mapping: migrationCursorInt(raw, "m"), Type: migrationCursorInt(raw, "t"), Start: migrationCursorInt(raw, "start"),
		Total: migrationInt(metadataField(raw, "total"), 0, metadataSafeInt), Restarts: migrationCursorInt(raw, "restarts"),
	}
	ids, err := migrationStrings(scanText(row, "libraries"))
	if err != nil {
		return prep, err
	}
	if cursor.Mapping >= int64(len(ids)) {
		return prep, api.ErrUnproven
	}
	mapping, ok := migrationSourceMapping(config, ids[cursor.Mapping])
	if !ok {
		return prep, api.Fail(409, migrationStale)
	}
	types := migrationItemTypes(mapping.library.Kind)
	if cursor.Type >= int64(len(types)) {
		return prep, api.ErrUnproven
	}
	if err := h.pin(r, config, row); err != nil {
		return prep, err
	}
	server := scanText(row, "server_id")
	total, items, err := config.migrationItems(r.Context(), server, mapping, types[cursor.Type], cursor.Start)
	if err != nil {
		return prep, err
	}
	if cursor.Total != nil && *cursor.Total != total {
		if cursor.Restarts >= 3 {
			return prep, api.Fail(409, "Jellyfin’s library kept changing while it was being read. Try again when it is idle.")
		}
		cursor.Start, cursor.Total, cursor.Restarts = 0, nil, cursor.Restarts+1
		return migrationPrepared{phase: "items", cursor: cursor, write: func(*api.Writing) (any, error) { return nil, nil }}, nil
	}
	type staged struct {
		item  *migrationSourceItem
		match migrationMatch
	}
	staging := []staged{}
	err = h.read(r, func(s *api.Scope) error {
		for _, item := range items {
			if item == nil {
				continue
			}
			m := migrationNoMatch("unmatched", migrationPending)
			if item.Type != "Series" {
				var err error
				m, err = migrationFileMatch(s, h.media, server, mapping, item)
				if err != nil {
					return err
				}
			}
			staging = append(staging, staged{item, m})
		}
		return nil
	})
	if err != nil {
		return prep, err
	}
	cursor.Start += migrationItemPageSize
	cursor.Total = &total
	prep.phase, prep.cursor = "items", cursor
	if cursor.Start >= total || len(items) == 0 {
		next := migrationItemCursor{Mapping: cursor.Mapping, Type: cursor.Type + 1}
		if next.Type >= int64(len(types)) {
			next.Mapping++
			next.Type = 0
		}
		prep.cursor = next
		if next.Mapping >= int64(len(ids)) {
			prep.phase, prep.cursor = "state", migrationUserCursor{}
		}
	}
	prep.write = func(w *api.Writing) (any, error) {
		for _, s := range staging {
			item, match := s.item, s.match
			snapshot, err := migrationJSON(item)
			if err != nil {
				return nil, err
			}
			var identity any
			if match.identity != nil {
				identity, err = migrationJSON(match.identity)
				if err != nil {
					return nil, err
				}
			}
			_, err = w.Exec(`INSERT INTO jellyfin_migration_items (migration_id,item_id,kind,library_id,snapshot,fingerprint,match,reason,file_id,title_id,episode_id,identity)
				VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
				ON CONFLICT(migration_id,item_id) DO UPDATE SET kind=excluded.kind,library_id=excluded.library_id,snapshot=excluded.snapshot,
				fingerprint=excluded.fingerprint,match=excluded.match,reason=excluded.reason,file_id=excluded.file_id,title_id=excluded.title_id,
				episode_id=excluded.episode_id,identity=excluded.identity
				WHERE excluded.match<>'outside' OR jellyfin_migration_items.match='outside'`,
				scanText(row, "id"), item.ID, migrationKind(item.Type), mapping.library.ID, snapshot, api.Digest(snapshot), match.match, match.reason,
				match.fileID, match.titleID, match.episodeID, identity)
			if err != nil {
				return nil, err
			}
		}
		return struct {
			Read int `json:"read"`
		}{len(items)}, nil
	}
	return prep, nil
}

func stageMigrationFeedback(w *api.Writing, run media.Row, user string, entry migrationSourceState) error {
	id := scanText(run, "id")
	owned := false
	if entry.likes == nil {
		var err error
		owned, err = sourceRowExists(w, `SELECT 1 FROM jellyfin_migration_feedback WHERE server_id=? AND source_user_id=? AND item_id=? AND state='owned'`,
			scanText(run, "server_id"), user, entry.id)
		if err != nil {
			return err
		}
	}
	if entry.likesMalformed || entry.likes == nil && !owned {
		_, err := w.Exec("DELETE FROM jellyfin_migration_user_feedback WHERE migration_id=? AND source_user_id=? AND item_id=?", id, user, entry.id)
		return err
	}
	var likes any
	if entry.likes != nil {
		likes = flag(*entry.likes)
	}
	_, err := w.Exec(`INSERT INTO jellyfin_migration_user_feedback (migration_id,source_user_id,item_id,type,likes,favorite) VALUES (?,?,?,?,?,?)
		ON CONFLICT(migration_id,source_user_id,item_id) DO UPDATE SET type=excluded.type,likes=excluded.likes,favorite=excluded.favorite`,
		id, user, entry.id, entry.itemType, likes, flag(entry.favorite))
	return err
}

func (h *jellyfinMigration) inventoryState(r *api.Request, config jellyfinMetadataConfig, row media.Row) (migrationPrepared, error) {
	var prep migrationPrepared
	id := scanText(row, "id")
	raw, err := jsjson.Parse(scanText(row, "cursor"))
	if err != nil {
		return prep, err
	}
	cursor := migrationUserCursor{
		User: migrationCursorInt(raw, "u"), Start: migrationCursorInt(raw, "start"),
		Total: migrationInt(metadataField(raw, "total"), 0, metadataSafeInt), Restarts: migrationCursorInt(raw, "restarts"),
	}
	var users []media.Row
	err = h.read(r, func(s *api.Scope) error {
		var e error
		users, e = scanRows(s, "SELECT source_user_id FROM jellyfin_migration_users WHERE migration_id=? ORDER BY rowid", id)
		return e
	})
	if err != nil {
		return prep, err
	}
	if cursor.User >= int64(len(users)) {
		return migrationPrepared{phase: "finalize", cursor: emptyDetail{}, write: func(*api.Writing) (any, error) {
			return struct {
				Read int `json:"read"`
			}{}, nil
		}}, nil
	}
	user := scanText(users[cursor.User], "source_user_id")
	total, entries, err := config.migrationUserState(r.Context(), user, cursor.Start)
	if err != nil {
		return prep, err
	}
	likes := row["likes_read"].Truthy()
	if cursor.Total != nil && *cursor.Total != total {
		if cursor.Restarts >= 3 {
			return prep, api.Fail(409, "Jellyfin’s viewing state kept changing while it was being read. Try again when it is idle.")
		}
		cursor.Start, cursor.Total, cursor.Restarts = 0, nil, cursor.Restarts+1
		return migrationPrepared{phase: "state", cursor: cursor, write: func(w *api.Writing) (any, error) {
			if !likes {
				return nil, nil
			}
			_, err := w.Exec("DELETE FROM jellyfin_migration_user_feedback WHERE migration_id=? AND source_user_id=?", id, user)
			return nil, err
		}}, nil
	}
	cursor.Start += migrationUserStatePageSize
	cursor.Total = &total
	prep.phase, prep.cursor = "state", cursor
	if cursor.Start >= total {
		prep.cursor = migrationUserCursor{User: cursor.User + 1}
		if cursor.User+1 >= int64(len(users)) {
			prep.phase, prep.cursor = "finalize", emptyDetail{}
		}
	}
	prep.write = func(w *api.Writing) (any, error) {
		result := struct {
			Read int `json:"read"`
			Kept int `json:"kept"`
		}{}
		for _, entry := range entries {
			if entry.hasViewingState() {
				result.Read++
			}
			staged, err := sourceRowExists(w, `SELECT 1 FROM jellyfin_migration_items WHERE migration_id=? AND item_id=? AND match IN ('exact','grouped','unmatched')`, id, entry.id)
			if err != nil {
				return nil, err
			}
			if !staged {
				continue
			}
			if likes {
				if err := stageMigrationFeedback(w, row, user, entry); err != nil {
					return nil, err
				}
			}
			if !entry.hasViewingState() {
				continue
			}
			if _, err := w.Exec(`INSERT INTO jellyfin_migration_user_items (migration_id,source_user_id,item_id,type,played,position_ticks,play_count,favorite,last_played_at)
				VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(migration_id,source_user_id,item_id) DO UPDATE SET type=excluded.type,played=excluded.played,
				position_ticks=excluded.position_ticks,play_count=excluded.play_count,favorite=excluded.favorite,last_played_at=excluded.last_played_at`,
				id, user, entry.id, entry.itemType, flag(entry.played), entry.position, entry.plays, flag(entry.favorite), entry.last); err != nil {
				return nil, err
			}
			result.Kept++
		}
		return result, nil
	}
	return prep, nil
}

func (h *jellyfinMigration) finalize(row media.Row) migrationPrepared {
	return migrationPrepared{phase: "review", cursor: emptyDetail{}, write: func(w *api.Writing) (any, error) {
		id, server := scanText(row, "id"), scanText(row, "server_id")
		series, err := scanRows(w, "SELECT item_id,json_extract(snapshot,'$.valid') valid FROM jellyfin_migration_items WHERE migration_id=? AND kind='series'", id)
		if err != nil {
			return nil, err
		}
		for _, run := range series {
			item := scanText(run, "item_id")
			matched, err := scanRows(w, `SELECT DISTINCT title_id FROM jellyfin_migration_items WHERE migration_id=? AND kind='episode'
				AND match='exact' AND json_extract(snapshot,'$.seriesId')=?`, id, item)
			if err != nil {
				return nil, err
			}
			titles := make([]string, 0, len(matched))
			for _, r := range matched {
				titles = append(titles, scanText(r, "title_id"))
			}
			match, err := migrationSeriesMatch(&w.Scope, server, item, run["valid"].Truthy(), titles)
			if err != nil {
				return nil, err
			}
			if _, err := w.Exec("UPDATE jellyfin_migration_items SET match=?,reason=?,title_id=? WHERE migration_id=? AND item_id=?", match.match, match.reason, match.titleID, id, item); err != nil {
				return nil, err
			}
		}
		for _, pair := range []struct{ kind, column string }{{"IN ('movie','series')", "title_id"}, {"='episode'", "episode_id"}} {
			statement := fmt.Sprintf(`UPDATE jellyfin_migration_items SET match='grouped',reason=? WHERE migration_id=? AND match='exact' AND kind %s
				AND %s IN (SELECT %s FROM jellyfin_migration_items WHERE migration_id=? AND match='exact' AND kind %s GROUP BY %s HAVING COUNT(*)>1)`,
				pair.kind, pair.column, pair.column, pair.kind, pair.column)
			if _, err := w.Exec(statement, migrationGrouped, id, id); err != nil {
				return nil, err
			}
		}
		seasons, err := scanRows(w, `SELECT json_extract(i.snapshot,'$.seasonId') season_id,GROUP_CONCAT(DISTINCT e.title_id || ':' || e.season) natives
			FROM jellyfin_migration_items i JOIN episodes e ON e.id=i.episode_id
			WHERE i.migration_id=? AND i.kind='episode' AND i.match IN ('exact','grouped') AND json_extract(i.snapshot,'$.seasonId') IS NOT NULL GROUP BY season_id`, id)
		if err != nil {
			return nil, err
		}
		for _, season := range seasons {
			native := scanText(season, "natives")
			if strings.Contains(native, ",") {
				continue
			}
			if _, err := w.Exec(`UPDATE jellyfin_migration_items SET identity=json_set(COALESCE(identity,'{}'),'$.season',?)
				WHERE migration_id=? AND kind='episode' AND json_extract(snapshot,'$.seasonId')=?`, native, id, scanText(season, "season_id")); err != nil {
				return nil, err
			}
		}
		_, err = w.Exec("UPDATE jellyfin_migrations SET state='review' WHERE id=? AND state='inventory'", id)
		return struct {
			Finalized bool `json:"finalized"`
		}{true}, err
	}}
}
