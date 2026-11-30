package routes

import (
	"errors"
	"math"
	"regexp"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/store"
)

const (
	historyExportFormat   = "lantern.viewing-history-export"
	historyExportMaxItems = 50000
	historyExportMaxBytes = 32 * 1024 * 1024
	historyExportTitle    = "t.name title_name,t.kind title_kind,t.year title_year,t.external_ids title_external_ids,m.provider_id title_tmdb"
	historyExportGlob     = "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z"
)

var historyExportTables = []store.Table{
	{Name: "viewing_sessions", Columns: []string{"id", "profile_id", "title_id", "item_id", "source", "position", "duration", "completed", "started_at", "updated_at"}},
	{Name: "titles", Columns: []string{"id", "name", "kind", "year", "external_ids", "age_rating"}},
	{Name: "title_metadata", Columns: []string{"title_id", "provider_id"}},
	{Name: "episodes", Columns: []string{"id", "title_id", "name", "season", "number"}},
	{Name: "files", Columns: []string{"title_id", "library_id"}},
}

var historyExportFamily = rateFamily{Bucket: "history-export:", Limit: 6, Group: "history-export", Members: []familyMember{
	{Node: "http.ts: if (path === 'history-export') {", Routes: []string{"GET history-export"}, Counted: []string{"POST history-export", "DELETE history-export", "PATCH history-export", "HEAD history-export"}},
}}

var (
	sqliteTimeShape = regexp.MustCompile(`^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?)(Z|[+-]\d{2}:\d{2})?$`)
	numericID       = regexp.MustCompile(`^[1-9]\d{0,11}$`)
	imdbID          = regexp.MustCompile(`^tt\d{5,12}$`)
	errUnknownTime  = errors.New("routes: an imported time is in a form only Node's date parser reads")
)

func historyExportRoutes() []api.Route {
	count := historyExportFamily.countDevice(nil)
	routes := []api.Route{{Group: "history-export", Method: "GET", Path: "history-export", Tables: historyExportTables, ProxyCount: count, Inspect: inspectHistoryExport, Handle: exportHistory}}
	for _, method := range []string{"POST", "DELETE", "PATCH", "HEAD"} {
		routes = append(routes, api.Route{Group: "history-export", Method: method, Path: "history-export", Tables: historyExportTables, Count: fallbackCount(count)})
	}
	return routes
}

type exportProviders struct {
	TMDB any `json:"tmdb"`
	IMDB any `json:"imdb"`
	TVDB any `json:"tvdb"`
}

type exportTitle struct {
	LanternID   any             `json:"lanternId"`
	Name        any             `json:"name"`
	Kind        string          `json:"kind"`
	Year        any             `json:"year"`
	ProviderIDs exportProviders `json:"providerIds"`
}

type exportEpisode struct {
	LanternID any `json:"lanternId"`
	Season    any `json:"season"`
	Number    any `json:"number"`
	Name      any `json:"name"`
}

type exportEvent struct {
	ID                      any            `json:"id"`
	Source                  string         `json:"source"`
	Action                  string         `json:"action"`
	Title                   exportTitle    `json:"title"`
	Episode                 *exportEpisode `json:"episode"`
	Completed               bool           `json:"completed"`
	ReportedPositionSeconds any            `json:"reportedPositionSeconds"`
	MediaDurationSeconds    any            `json:"mediaDurationSeconds"`
	StartedAt               any            `json:"startedAt"`
	UpdatedAt               any            `json:"updatedAt"`
}

type exportImported struct {
	Title                 exportTitle    `json:"title"`
	Episode               *exportEpisode `json:"episode"`
	Completed             any            `json:"completed"`
	SourcePositionSeconds any            `json:"sourcePositionSeconds"`
	MediaDurationSeconds  any            `json:"mediaDurationSeconds"`
	SourcePlayCount       any            `json:"sourcePlayCount"`
	SourceLastPlayedAt    any            `json:"sourceLastPlayedAt"`
	ImportedAt            any            `json:"importedAt"`
}

type exportProfile struct {
	Name any `json:"name"`
}

type exportScope struct {
	AgeLimit any      `json:"ageLimit"`
	Included []string `json:"included"`
	Excluded []string `json:"excluded"`
}

type exportUnits struct {
	Positions  string `json:"positions"`
	Durations  string `json:"durations"`
	Timestamps string `json:"timestamps"`
}

type exportCounts struct {
	PlaybackSessions any `json:"playbackSessions"`
	ManualChanges    any `json:"manualChanges"`
	ImportedRecords  any `json:"importedRecords"`
}

type historyExport struct {
	Format          string           `json:"format"`
	SchemaVersion   int              `json:"schemaVersion"`
	ExportedAt      string           `json:"exportedAt"`
	Complete        bool             `json:"complete"`
	Profile         exportProfile    `json:"profile"`
	Scope           exportScope      `json:"scope"`
	Units           exportUnits      `json:"units"`
	Counts          exportCounts     `json:"counts"`
	Events          []exportEvent    `json:"events"`
	ImportedRecords []exportImported `json:"importedRecords"`
}

func groupedInteger(value float64) string {
	text := api.JSString(value)
	var out strings.Builder
	for i := 0; i < len(text); {
		if text[i] < '0' || text[i] > '9' {
			out.WriteByte(text[i])
			i++
			continue
		}
		end := i
		for end < len(text) && text[end] >= '0' && text[end] <= '9' {
			end++
		}
		run := text[i:end]
		wordBefore := i > 0 && (text[i-1] == '_' || text[i-1] >= 'a' && text[i-1] <= 'z' || text[i-1] >= 'A' && text[i-1] <= 'Z')
		for j := range len(run) {
			if (j > 0 || wordBefore) && (len(run)-j)%3 == 0 {
				out.WriteByte(',')
			}
			out.WriteByte(run[j])
		}
		i = end
	}
	return out.String()
}

func tooLarge(what string, found, limit float64) error {
	return api.Fail(413, "Your viewing history has "+groupedInteger(found)+" "+what+", more than the "+groupedInteger(limit)+" this server exports in one file. Nothing was downloaded. Ask your server administrator for help exporting it.")
}

func strictEqual(a, b any) bool {
	switch x := a.(type) {
	case nil, bool, float64, string:
		switch b.(type) {
		case nil, bool, float64, string:
			return x == b
		}
	}
	return false
}

func finiteNumber(value any) (float64, bool) {
	number, ok := value.(float64)
	return number, ok && !math.IsInf(number, 0) && !math.IsNaN(number)
}

func exportSeconds(value any) any {
	if number, ok := finiteNumber(value); ok && number >= 0 {
		return number
	}
	return nil
}

func exportRuntime(value any) any {
	if number, ok := exportSeconds(value).(float64); ok && number > 0 {
		return number
	}
	return nil
}

func exportCount(value any) any {
	if number, ok := finiteNumber(value); ok && number == math.Trunc(number) && number >= 0 {
		return number
	}
	return nil
}

func sqliteTime(value any) (any, error) {
	text, ok := value.(string)
	if !ok {
		return nil, nil
	}
	match := sqliteTimeShape.FindStringSubmatch(text)
	if match == nil {
		return nil, nil
	}
	zone := match[3]
	if zone == "" {
		zone = "Z"
	}
	instant, ok := jsdate.Parse(match[1] + "T" + match[2] + zone)
	if !ok {
		return nil, nil
	}
	return jsdate.ISOString(instant)
}

func isoTime(value any) (any, error) {
	switch v := value.(type) {
	case float64:
		if _, finite := finiteNumber(v); !finite {
			return nil, nil
		}
		return jsdate.ISOString(v)
	case string:
		if len(jsstring.Units(v)) > 40 {
			return nil, nil
		}
		if !jsdate.Known(v) {
			return nil, errUnknownTime
		}
		instant, ok := jsdate.Parse(v)
		if !ok {
			return nil, nil
		}
		return jsdate.ISOString(instant)
	}
	return nil, nil
}

func providerID(value any, pattern *regexp.Regexp) any {
	text := ""
	switch v := value.(type) {
	case float64:
		text = api.JSString(v)
	case string:
		text = v
	}
	if pattern.MatchString(text) {
		return text
	}
	return nil
}

func externalIDs(value any) *jsjson.Object {
	raw := "{}"
	switch v := value.(type) {
	case string:
		raw = v
	case nil:
	default:
		return nil
	}
	parsed, err := jsjson.Parse(raw)
	if err != nil {
		return nil
	}
	object, _ := parsed.(*jsjson.Object)
	return object
}

func idOf(ids *jsjson.Object, key string) any {
	if ids == nil {
		return nil
	}
	value, _ := ids.Get(key)
	return value
}

func historyTitle(r media.Row) exportTitle {
	ids := externalIDs(r["title_external_ids"].JS())
	tmdb := idOf(ids, "tmdb")
	if tmdb == nil {
		tmdb = r["title_tmdb"].JS()
	}
	kind := "movie"
	if r["title_kind"].JS() == any("series") {
		kind = "series"
	}
	var year any
	if number, ok := finiteNumber(r["title_year"].JS()); ok && number == math.Trunc(number) && number > 0 {
		year = number
	}
	return exportTitle{
		LanternID: r["title_id"].JS(), Name: r["title_name"].JS(), Kind: kind, Year: year,
		ProviderIDs: exportProviders{TMDB: providerID(tmdb, numericID), IMDB: providerID(idOf(ids, "imdb"), imdbID), TVDB: providerID(idOf(ids, "tvdb"), numericID)},
	}
}

func historyEpisode(r media.Row) *exportEpisode {
	if r["title_kind"].JS() != any("series") || strictEqual(r["item_id"].JS(), r["title_id"].JS()) {
		return nil
	}
	episode := &exportEpisode{LanternID: r["item_id"].JS()}
	if !r["episode_id"].IsNull() {
		episode.Season, episode.Number, episode.Name = r["season"].JS(), r["number"].JS(), r["episode_name"].JS()
	}
	return episode
}

func historyEvent(r media.Row) (exportEvent, error) {
	manual := r["source"].JS() == any("manual")
	completed := r["completed"].Truthy()
	event := exportEvent{ID: r["id"].JS(), Source: "playback", Action: "played", Title: historyTitle(r), Episode: historyEpisode(r), Completed: completed, MediaDurationSeconds: exportRuntime(r["duration"].JS())}
	switch {
	case manual && completed:
		event.Source, event.Action = "manual", "marked-watched"
	case manual:
		event.Source, event.Action = "manual", "marked-unwatched"
	default:
		event.ReportedPositionSeconds = exportSeconds(r["position"].JS())
	}
	var err error
	if event.StartedAt, err = sqliteTime(r["started_at"].JS()); err != nil {
		return exportEvent{}, err
	}
	event.UpdatedAt, err = sqliteTime(r["updated_at"].JS())
	return event, err
}

func historyImported(r media.Row) (exportImported, error) {
	record := exportImported{Title: historyTitle(r), Episode: historyEpisode(r), SourcePositionSeconds: exportSeconds(r["position"].JS()),
		MediaDurationSeconds: exportRuntime(r["duration"].JS()), SourcePlayCount: exportCount(r["play_count"].JS())}
	if !r["completed"].IsNull() {
		record.Completed = r["completed"].Truthy()
	}
	var err error
	if record.SourceLastPlayedAt, err = isoTime(r["source_last_played_at"].JS()); err != nil {
		return exportImported{}, err
	}
	record.ImportedAt, err = isoTime(r["imported_at"].JS())
	return record, err
}

func importTable(s *api.Scope) (bool, error) {
	rows, err := scanAll(s, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_import_entries'")
	return len(rows) > 0, err
}

func inspectHistoryExport(r *api.Request) (bool, error) {
	if err := historyExportFamily.hit(r, r.Device); err != nil {
		return false, err
	}
	toNode := false
	err := r.Read(func(s *api.Scope) error {
		present, err := importTable(s)
		if err != nil || !present {
			return err
		}
		clause, params, err := s.TitleScopeSQL("t")
		if err != nil {
			return err
		}
		where := "h.profile_id=? AND h.kind='progress' AND " + ageClause + " AND " + clause
		args := append([]any{s.Profile.ID, s.Profile.AgeLimit, s.Profile.AgeLimit}, params...)
		counted, err := scanAll(s, "SELECT COUNT(*) n FROM history_import_entries h JOIN titles t ON t.id=h.title_id WHERE "+where, args...)
		if err != nil || api.Number(counted[0]["n"].JS()) > historyExportMaxItems {
			return err
		}
		rows, err := scanAll(s, `SELECT h.source_last_played_at,h.imported_at FROM history_import_entries h JOIN titles t ON t.id=h.title_id WHERE `+where+`
      AND ((typeof(h.source_last_played_at)='text' AND NOT h.source_last_played_at GLOB ?) OR (typeof(h.imported_at)='text' AND NOT h.imported_at GLOB ?)) LIMIT ?`,
			append(args, historyExportGlob, historyExportGlob, historyExportMaxItems+1)...)
		for _, row := range rows {
			for _, column := range []string{"source_last_played_at", "imported_at"} {
				if _, err := isoTime(row[column].JS()); errors.Is(err, errUnknownTime) {
					toNode = true
				}
			}
		}
		return err
	})
	if err != nil {
		return false, err
	}
	return r.HandBack(toNode, api.Fail(409, "Viewing history cannot be exported because it contains a date this standalone Lantern server cannot interpret."))
}

func exportHistory(r *api.Request) (api.Response, error) {
	if r.Profile.AccountID == "demo-household" {
		return api.Response{}, api.Fail(403, "Demo profiles cannot export viewing history.")
	}
	var document historyExport
	err := r.Read(func(s *api.Scope) error {
		if s.Profile.ID != r.Profile.ID {
			return api.Fail(409, api.MessageProfileSwitched)
		}
		if s.Profile.AccountID != r.Profile.AccountID || !strictEqual(s.Profile.AgeLimit, r.Profile.AgeLimit) {
			return api.Fail(409, "Your profile or its access changed. Choose your profile again, then retry.")
		}
		clause, params, err := s.TitleScopeSQL("t")
		if err != nil {
			return err
		}
		where := func(owner string) (string, []any) {
			return owner + " AND " + ageClause + " AND " + clause, append([]any{s.Profile.ID, s.Profile.AgeLimit, s.Profile.AgeLimit}, params...)
		}
		sessions, args := where("v.profile_id=?")
		counts, err := scanAll(s, `SELECT COALESCE(SUM(v.source='playback'),0) playback,COALESCE(SUM(v.source='manual'),0) manual,COUNT(*) total
       FROM viewing_sessions v JOIN titles t ON t.id=v.title_id WHERE `+sessions, args...)
		if err != nil {
			return err
		}
		total := api.Number(counts[0]["total"].JS())
		if total > historyExportMaxItems {
			return tooLarge("viewing entries", total, historyExportMaxItems)
		}
		present, err := importTable(s)
		if err != nil {
			return err
		}
		entries, entryArgs := where("h.profile_id=? AND h.kind='progress'")
		imported := 0.0
		if present {
			rows, err := scanAll(s, `SELECT COUNT(*) n FROM history_import_entries h JOIN titles t ON t.id=h.title_id
           WHERE `+entries, entryArgs...)
			if err != nil {
				return err
			}
			imported = api.Number(rows[0]["n"].JS())
		}
		if imported > historyExportMaxItems {
			return tooLarge("imported history records", imported, historyExportMaxItems)
		}
		eventRows, err := scanAll(s, `SELECT v.id,v.title_id,v.item_id,v.source,v.position,v.duration,v.completed,v.started_at,v.updated_at,
         `+historyExportTitle+`,e.id episode_id,e.name episode_name,e.season,e.number
         FROM viewing_sessions v JOIN titles t ON t.id=v.title_id
         LEFT JOIN title_metadata m ON m.title_id=t.id
         LEFT JOIN episodes e ON e.id=v.item_id AND e.title_id=v.title_id
         WHERE `+sessions+`
         ORDER BY v.updated_at DESC,v.id DESC LIMIT ?`, append(args, historyExportMaxItems+1)...)
		if err != nil {
			return err
		}
		document.Events = make([]exportEvent, 0, len(eventRows))
		for _, row := range eventRows {
			event, err := historyEvent(row)
			if err != nil {
				return err
			}
			document.Events = append(document.Events, event)
		}
		document.ImportedRecords = []exportImported{}
		if present {
			rows, err := scanAll(s, `SELECT h.title_id,h.item_id,h.position,h.duration,h.completed,h.play_count,h.source_last_played_at,h.imported_at,
             `+historyExportTitle+`,e.id episode_id,e.name episode_name,e.season,e.number
             FROM history_import_entries h JOIN titles t ON t.id=h.title_id
             LEFT JOIN title_metadata m ON m.title_id=t.id
             LEFT JOIN episodes e ON e.id=h.item_id AND e.title_id=h.title_id
             WHERE `+entries+`
             ORDER BY h.imported_at DESC,h.source_key,h.source_item LIMIT ?`, append(entryArgs, historyExportMaxItems+1)...)
			if err != nil {
				return err
			}
			for _, row := range rows {
				record, err := historyImported(row)
				if errors.Is(err, errUnknownTime) {
					return api.Busy()
				}
				if err != nil {
					return err
				}
				document.ImportedRecords = append(document.ImportedRecords, record)
			}
		}
		if float64(len(document.Events)) != total || float64(len(document.ImportedRecords)) != imported {
			return api.Fail(500, "Your viewing history changed while it was being read. Nothing was downloaded.")
		}
		exportedAt, err := jsdate.ISOString(float64(r.Now()))
		if err != nil {
			return err
		}
		excluded := "Nothing is hidden by an age limit on this profile."
		if s.Profile.AgeLimit != nil {
			excluded = "Titles rated above " + api.JSString(s.Profile.AgeLimit) + " or without a rating, under this profile's age limit."
		}
		document.Format, document.SchemaVersion, document.ExportedAt, document.Complete = historyExportFormat, 1, exportedAt, true
		document.Profile = exportProfile{Name: s.Profile.Name}
		document.Scope = exportScope{
			AgeLimit: s.Profile.AgeLimit,
			Included: []string{
				`Playback sessions Lantern recorded for this profile (source "playback").`,
				`Watched and unwatched changes made in Lantern (source "manual").`,
				"Viewing history imported into this profile from another server, as recorded at import time (importedRecords).",
			},
			Excluded: []string{
				excluded,
				"Other profiles, and any household or administrator view.",
				"Favourites, requests, reports, notifications and recordings.",
				"Resume positions on their own: each item’s current progress is not a separate record.",
				"Measured watch time: positions are where playback was reported, not how long you watched.",
				"Source account links, source item identifiers and file locations.",
			},
		}
		document.Units = exportUnits{Positions: "seconds", Durations: "seconds", Timestamps: "UTC ISO 8601"}
		document.Counts = exportCounts{PlaybackSessions: api.Number(counts[0]["playback"].JS()), ManualChanges: api.Number(counts[0]["manual"].JS()), ImportedRecords: imported}
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	payload, err := jsjson.Marshal(document)
	if err != nil {
		return api.Response{}, err
	}
	if len(payload) > historyExportMaxBytes {
		return api.Response{}, api.Fail(413, "Your viewing history export would be "+strconv.Itoa((len(payload)+1048575)/1048576)+" MB, more than the "+strconv.Itoa(historyExportMaxBytes/1048576)+" MB this server sends in one file. Nothing was downloaded. Ask your server administrator for help exporting it.")
	}
	return api.Response{Status: 200, Payload: payload, ContentType: "application/json; charset=utf-8",
		Disposition: `attachment; filename="lantern-viewing-history-` + document.ExportedAt[:10] + `.json"`, CacheControl: "private, no-store"}, nil
}
