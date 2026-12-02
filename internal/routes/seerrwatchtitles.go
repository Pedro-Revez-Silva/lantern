package routes

import (
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
)

var watchUnresolvedTitles = map[string]string{
	"missing": "title-missing-in-seerr", "unreadable": "title-unreadable", "adult": "title-adult",
	"over-limit": "title-over-limit", "source-error": "title-source-error",
}

type watchAlternates struct {
	held   map[string]bool
	staged map[string]int
}

func watchDescriptor(s *api.Scope, move media.Row, kind string, id int) (media.Row, error) {
	return firstRow(s, "SELECT * FROM seerr_watchlist_titles WHERE move_id=? AND kind=? AND tmdb_id=?", move["id"].JS(), kind, id)
}

func watchTitles(s *api.Scope, move media.Row) ([]media.Row, error) {
	return scanAll(s, "SELECT * FROM seerr_watchlist_titles WHERE move_id=? ORDER BY position", move["id"].JS())
}

func watchAlternateKeys(descriptor media.Row, provider any) []string {
	var keys []string
	kind := scanText(descriptor, "kind")
	if imdb := metadataText(arrValue(arrValue(provider, "external_ids"), "imdb_id"), 30); imdb != "" {
		keys = append(keys, kind+":imdb:"+strings.ToLower(imdb))
	}
	if tvdb := descriptor["tvdb_id"].JS(); tvdb != nil {
		keys = append(keys, kind+":tvdb:"+api.JSString(tvdb))
	}
	return keys
}

func seerrHeldAlternateKeys(s *api.Scope) (map[string]bool, error) {
	held := map[string]bool{}
	add := func(kind, provider string, value any) {
		if value != nil && value != "" {
			held[kind+":"+provider+":"+strings.ToLower(api.JSString(value))] = true
		}
	}
	rows, err := scanAll(s, `SELECT kind,CAST(json_extract(external_ids,'$.imdb') AS TEXT) imdb,
		CAST(json_extract(external_ids,'$.tvdb') AS TEXT) tvdb FROM titles WHERE json_valid(external_ids)`)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		kind := scanText(row, "kind")
		add(kind, "imdb", row["imdb"].JS())
		add(kind, "tvdb", row["tvdb"].JS())
	}
	exists, err := tablePresent(s, "jellyfin_migration_provider_ids")
	if err != nil {
		return nil, err
	}
	if exists {
		rows, err := scanAll(s, `SELECT t.kind,p.provider,p.value FROM jellyfin_migration_provider_ids p JOIN titles t ON t.id=p.title_id
			WHERE p.provider IN ('imdb','tvdb')`)
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			add(scanText(row, "kind"), scanText(row, "provider"), row["value"].JS())
		}
	}
	return held, nil
}

func watchAlternateIndex(s *api.Scope, move media.Row) (watchAlternates, error) {
	held, err := seerrHeldAlternateKeys(s)
	alternates := watchAlternates{held: held, staged: map[string]int{}}
	if err != nil {
		return alternates, err
	}
	rows, err := scanAll(s, "SELECT * FROM seerr_watchlist_titles WHERE move_id=? AND state='described'", move["id"].JS())
	if err != nil {
		return alternates, err
	}
	for _, row := range rows {
		provider, err := jsjson.Parse(scanText(row, "provider"))
		if err != nil {
			return alternates, err
		}
		for _, key := range watchAlternateKeys(row, provider) {
			alternates.staged[key]++
		}
	}
	return alternates, nil
}

func (a watchAlternates) conflicts(descriptor media.Row, provider any) bool {
	for _, key := range watchAlternateKeys(descriptor, provider) {
		if a.held[key] || a.staged[key] > 1 {
			return true
		}
	}
	return false
}

func watchDescriptorName(kind string, provider any) string {
	name := "title"
	if kind == "series" {
		name = "name"
	}
	return jsstring.Trim(metadataText(arrValue(provider, name), 300))
}

func watchCreationOutcome(s *api.Scope, move media.Row, profile api.Profile, item watchPlannedItem, alternates watchAlternates) (watchPlannedItem, error) {
	desc, err := watchDescriptor(s, move, item.kind, item.id)
	if err != nil {
		return item, err
	}
	state := scanText(desc, "state")
	if outcome := watchUnresolvedTitles[state]; outcome != "" {
		item.outcome = outcome
		return item, nil
	}
	if state != "described" {
		return item, nil
	}
	provider, err := jsjson.Parse(scanText(desc, "provider"))
	if err != nil {
		return item, err
	}
	if alternates.conflicts(desc, provider) {
		item.outcome = "title-identity-conflict"
		return item, nil
	}
	_, age, err := metadataCertification(provider, item.kind, scanText(move, "country"))
	if err != nil {
		return item, err
	}
	if profile.AgeLimit != nil && (age == nil || float64(*age) > api.Number(profile.AgeLimit)) {
		item.outcome = "not-classified-for-profile"
		return item, nil
	}
	owner, err := watchItemOwnership(s, move, item)
	item.outcome = "create"
	if scanText(owner, "state") == "released" {
		item.outcome = "native-choice-kept"
	}
	return item, err
}

func watchTitlesView(s *api.Scope, move media.Row, items []watchPlannedItem) (*jsjson.Object, error) {
	titles, err := watchTitles(s, move)
	if err != nil {
		return nil, err
	}
	counts := map[string]int{}
	var failure any
	for _, row := range titles {
		state := scanText(row, "state")
		counts[state]++
		if state != "wanted" || !row["revision"].Truthy() || failure != nil {
			continue
		}
		cursor, err := watchCursorOf(move)
		if err != nil {
			return nil, err
		}
		serverErrors := scanInt(row, "server_errors")
		failure = seerrObject("kind", row["kind"].JS(), "tmdbId", row["tmdb_id"].JS(), "serverErrors", serverErrors,
			"status", row["last_status"].JS(), "revision", row["revision"].JS(),
			"canLeaveOut", scanText(move, "state") == "reading" && cursor.Phase == "describe" && serverErrors >= 2)
	}
	create := map[string]bool{}
	for _, item := range items {
		if item.outcome == "create" || item.outcome == "created" {
			create[watchItemKey(item.kind, item.id)] = true
		}
	}
	return seerrObject("total", len(titles), "counts", watchCounts(counts), "toCreate", len(create), "failure", failure), nil
}

func (h *seerrRoutes) seedWatchTitles(w *api.Writing, move media.Row) error {
	people, err := watchPeople(&w.Scope, move)
	if err != nil {
		return err
	}
	cat, err := h.watchCatalogue(&w.Scope, move)
	if err != nil {
		return err
	}
	position := 0
	for _, person := range people {
		if scanText(person, "state") != "read" {
			continue
		}
		_, live, err := watchPersonProfile(&w.Scope, move, person)
		if err != nil {
			return err
		}
		if !live {
			continue
		}
		rows, err := scanAll(&w.Scope, `SELECT kind,tmdb_id FROM seerr_watchlist_items
			WHERE move_id=? AND source_user_id=? AND withdrawal=0 ORDER BY position`, move["id"].JS(), person["source_user_id"].JS())
		if err != nil {
			return err
		}
		for _, row := range rows {
			if len(cat.identities[watchItemKey(scanText(row, "kind"), scanInt(row, "tmdb_id"))]) > 0 {
				continue
			}
			state := "wanted"
			if position >= 1000 {
				state = "over-limit"
			}
			result, err := w.Exec("INSERT OR IGNORE INTO seerr_watchlist_titles (move_id,kind,tmdb_id,position,state) VALUES (?,?,?,?,?)",
				move["id"].JS(), row["kind"].JS(), row["tmdb_id"].JS(), position, state)
			if err != nil {
				return err
			}
			n, err := result.RowsAffected()
			if err != nil {
				return err
			}
			position += int(n)
		}
	}
	return nil
}

type watchedSeerrDescription struct {
	row    media.Row
	detail *seerrTitleDescription
}

func (h *seerrRoutes) describeWatchTitles(r *api.Request, move media.Row, config arrSeerrConfig) (watchPreparedStep, error) {
	var wanted []media.Row
	var cat watchCatalogue
	err := r.Read(func(s *api.Scope) error {
		var err error
		wanted, err = scanAll(s, "SELECT * FROM seerr_watchlist_titles WHERE move_id=? AND state='wanted' ORDER BY position LIMIT 10", move["id"].JS())
		if err == nil && len(wanted) > 0 {
			cat, err = h.watchCatalogue(s, move)
		}
		return err
	})
	if err != nil {
		return watchPreparedStep{}, err
	}
	if len(wanted) == 0 {
		return staticWatchStep("Ready to review.", "review", "review"), nil
	}
	results := make([]watchedSeerrDescription, 0, len(wanted))
	read := 0
	for _, row := range wanted {
		kind, id := scanText(row, "kind"), scanInt(row, "tmdb_id")
		result := watchedSeerrDescription{row: row}
		if len(cat.identities[watchItemKey(kind, id)]) == 0 {
			detail, err := h.source.sourceSeerrTitle(r.Context(), config, kind, id, true)
			if err != nil {
				var failure *seerrSourceError
				if errors.As(err, &failure) {
					h.recordWatchFailure(r, move, row, failure, results, config)
				}
				return watchPreparedStep{}, err
			}
			result.detail = &detail
			read++
		}
		results = append(results, result)
	}
	message := fmt.Sprintf("Described %d %s Lantern does not have yet.", read, seerrPlural(read, "title", "titles"))
	return watchPreparedStep{message, func(w *api.Writing, m media.Row) (watchCursor, string, error) {
		if err := h.commitWatchDescriptions(w, m, results); err != nil {
			return watchCursor{}, "", err
		}
		if len(wanted) < 10 {
			return watchCursorAt("review", 0), "review", nil
		}
		return watchCursor{}, "", nil
	}}, nil
}

func (h *seerrRoutes) commitWatchDescriptions(w *api.Writing, move media.Row, results []watchedSeerrDescription) error {
	cat, err := h.watchCatalogue(&w.Scope, move)
	if err != nil {
		return err
	}
	for _, result := range results {
		kind, id := scanText(result.row, "kind"), scanInt(result.row, "tmdb_id")
		state := "native"
		var provider, tvdb, fingerprint any
		if d := result.detail; d != nil && len(cat.identities[watchItemKey(kind, id)]) == 0 {
			state = d.state
			if state == "described" && arrFlag(d.provider, "adult") {
				state = "adult"
			}
			if state == "described" {
				provider, tvdb = seerrJSON(d.provider), d.tvdb
				fingerprint = arrHash([]any{d.provider, d.tvdb})
			}
		}
		if _, err := w.Exec(`UPDATE seerr_watchlist_titles SET state=?,provider=?,tvdb_id=?,fingerprint=?,
			server_errors=0,last_status=NULL,failure_step=NULL,revision=NULL WHERE move_id=? AND kind=? AND tmdb_id=? AND state='wanted'`,
			state, provider, tvdb, fingerprint, move["id"].JS(), kind, id); err != nil {
			return err
		}
	}
	return nil
}

func (h *seerrRoutes) recordWatchFailure(r *api.Request, move, row media.Row, failure *seerrSourceError, answered []watchedSeerrDescription, config arrSeerrConfig) {
	_ = r.Write(func(w *api.Writing) error {
		if err := metadataAdministrator(&w.Scope); err != nil {
			return err
		}
		id := scanText(move, "id")
		current, err := watchMove(&w.Scope, id)
		if err != nil {
			return err
		}
		cursor, err := watchCursorOf(current)
		step := scanInt(move, "step")
		if err != nil || cursor.Phase != "describe" || !current["active"].Truthy() ||
			scanText(current, "state") != "reading" || scanInt(current, "step") != step || h.watchConfigProblem(current, config) != "" {
			return err
		}
		for _, result := range answered {
			if result.detail == nil {
				continue
			}
			if _, err := w.Exec(`UPDATE seerr_watchlist_titles SET server_errors=0,last_status=NULL,failure_step=NULL,revision=NULL
				WHERE move_id=? AND kind=? AND tmdb_id=? AND state='wanted'`, id, result.row["kind"].JS(), result.row["tmdb_id"].JS()); err != nil {
				return err
			}
		}
		kind, tmdb := scanText(row, "kind"), scanInt(row, "tmdb_id")
		desc, err := watchDescriptor(&w.Scope, current, kind, tmdb)
		if err != nil || scanText(desc, "state") != "wanted" {
			return err
		}
		repeats := 0
		if failure.kind == "server-error" {
			repeats = scanInt(desc, "server_errors") + 1
		}
		rev := arrHash([]any{id, kind, tmdb, failure.kind, repeats, w.Now()})
		_, err = w.Exec(`UPDATE seerr_watchlist_titles SET server_errors=?,last_status=?,failure_step=?,revision=?
			WHERE move_id=? AND kind=? AND tmdb_id=? AND state='wanted'`, repeats, failure.status, step+1, rev, id, kind, tmdb)
		return err
	})
}

const watchNotFailing = "Lantern has no repeated Seerr server error for this title in this move."

func watchExclusionProblem(move, title media.Row, revision string) error {
	cursor, err := watchCursorOf(move)
	if err != nil {
		return err
	}
	switch {
	case !move["active"].Truthy() || scanText(move, "state") != "reading" || cursor.Phase != "describe":
		return api.Fail(409, "This move is not describing titles.")
	case scanText(title, "state") != "wanted" || scanInt(title, "server_errors") < 2 || !title["revision"].Truthy():
		return api.Fail(409, watchNotFailing)
	case scanText(title, "revision") != revision:
		return api.Fail(409, "This title’s failure changed since you looked at it. Refresh the move and review it again.")
	}
	return nil
}

func (h *seerrRoutes) leaveOutWatchTitle(r *api.Request, id, kind, rawTmdb string) (api.Response, error) {
	revision, err := watchReviewInput(r, "revision")
	if err != nil {
		return api.Response{}, err
	}
	if (kind != "movie" && kind != "series") || !seerrSourceID.MatchString(rawTmdb) {
		return api.Response{}, api.Fail(404, watchNotFailing)
	}
	tmdb, _ := strconv.Atoi(rawTmdb)
	var move media.Row
	var duplicate bool
	err = r.Read(func(s *api.Scope) error {
		var err error
		move, err = watchMove(s, id)
		if err != nil {
			return err
		}
		desc, err := watchDescriptor(s, move, kind, tmdb)
		if err != nil {
			return err
		}
		duplicate = scanText(desc, "state") == "source-error" && scanText(desc, "revision") == revision
		if duplicate {
			return nil
		}
		return watchExclusionProblem(move, desc, revision)
	})
	if err != nil {
		return api.Response{}, err
	}
	if duplicate {
		return h.watchDuplicateResponse(r, id, true)
	}
	release, err := h.lockWatch(id)
	if err != nil {
		return api.Response{}, err
	}
	defer release()
	config, err := h.readyWatchMove(r, move)
	if err != nil {
		return api.Response{}, err
	}
	if _, err := h.pinWatch(r, move, config); err != nil {
		return api.Response{}, err
	}
	err = r.Write(func(w *api.Writing) error {
		if err := metadataAdministrator(&w.Scope); err != nil {
			return err
		}
		move, err := watchMove(&w.Scope, id)
		if err != nil {
			return err
		}
		if problem := h.watchConfigProblem(move, config); problem != "" {
			return api.Fail(409, problem)
		}
		desc, err := watchDescriptor(&w.Scope, move, kind, tmdb)
		if err != nil {
			return err
		}
		if err := watchExclusionProblem(move, desc, revision); err != nil {
			return err
		}
		now := w.Now()
		if _, err := w.Exec(`UPDATE seerr_watchlist_titles SET state='source-error',decided_by=?,decided_at=?
			WHERE move_id=? AND kind=? AND tmdb_id=? AND state='wanted' AND revision=?`, w.Profile.ID, now, id, kind, tmdb, revision); err != nil {
			return err
		}
		_, err = w.Exec("UPDATE seerr_watchlist_moves SET updated_at=? WHERE id=?", now, id)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return h.watchDuplicateResponse(r, id, false)
}

func createWatchNativeTitle(w *api.Writing, move, desc media.Row, provider any, now int64) (string, error) {
	kind := scanText(desc, "kind")
	name := watchDescriptorName(kind, provider)
	if name == "" || arrFlag(provider, "adult") {
		return "", nil
	}
	seasons := metadataSeasons(provider)
	seen := map[int64]bool{}
	for _, season := range seasons {
		if seen[season.number] {
			return "", nil
		}
		seen[season.number] = true
	}
	imdb := metadataText(arrValue(arrValue(provider, "external_ids"), "imdb_id"), 30)
	title, err := insertSeerrNativeTitle(w, kind, scanText(move, "country"), name, provider, imdb, desc["tvdb_id"].JS(), seasons, now)
	if err != nil {
		return "", err
	}
	_, err = w.Exec(`INSERT INTO seerr_watchlist_creation_events
		(instance_id,move_id,kind,tmdb_id,title_id,fingerprint,actor_id,created_at) VALUES (?,?,?,?,?,?,?,?)`,
		move["instance_id"].JS(), move["id"].JS(), kind, desc["tmdb_id"].JS(), title, desc["fingerprint"].JS(), w.Profile.ID, now)
	return title, err
}

func insertSeerrNativeTitle(w *api.Writing, kind, country, name string, provider any, imdb string, tvdb any, seasons []metadataSeason, now int64) (string, error) {
	label, age, err := metadataCertification(provider, kind, country)
	if err != nil {
		return "", err
	}
	details := buildMetadataDetails(provider, country, label, now)
	external := seerrObject("tmdb", arrValue(provider, "id"))
	if imdb != "" {
		external.Set("imdb", imdb)
	}
	if kind == "series" && tvdb != nil {
		external.Set("tvdb", tvdb)
	}
	duration := float64(0)
	if kind == "movie" {
		duration = math.Max(0, math.Min(1440, metadataNumber(arrValue(provider, "runtime"), 0))) * 60
	}
	title := randomID()
	if _, err := w.Exec(`INSERT INTO titles (id,name,kind,year,overview,genres,age_rating,duration,poster,backdrop,external_ids)
		VALUES (?,?,?,?,?,?,?,?,?,?,?)`, title, name, kind,
		metadataYear(metadataFirst(arrValue(provider, "release_date"), arrValue(provider, "first_air_date"))),
		metadataText(arrValue(provider, "overview"), 4000), seerrJSON(metadataGenres(provider)), age, duration,
		metadataImage(arrValue(provider, "poster_path"), "w342"), metadataImage(arrValue(provider, "backdrop_path"), "w1280"), seerrJSON(external)); err != nil {
		return "", err
	}
	if _, err := w.Exec("INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,?,?,?)", title,
		arrValue(provider, "id"), kind, seerrJSON(details)); err != nil {
		return "", err
	}
	if kind == "series" {
		for _, season := range seasons {
			if _, err := w.Exec("INSERT INTO title_seasons (title_id,number,name,episode_count) VALUES (?,?,?,?)",
				title, season.number, season.name, season.count); err != nil {
				return "", err
			}
		}
	}
	return title, nil
}
