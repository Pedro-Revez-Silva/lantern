package routes

import (
	"fmt"
	"math"
	"regexp"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

const historyNoTitle = "No Lantern title available to this profile has this provider identity."

type historyDecisions struct {
	Mappings  *jsjson.Object `json:"mappings"`
	Overrides []string       `json:"overrides"`
}

type historyApply struct {
	kind      string
	position  float64
	duration  float64
	completed bool
}

func (a *historyApply) fingerprint() any {
	if a == nil {
		return nil
	}
	if a.kind == "favorite" {
		return seerrObject("kind", a.kind)
	}
	return seerrObject("kind", a.kind, "position", a.position, "duration", a.duration, "completed", a.completed)
}

type historyEntry struct {
	Ref              string         `json:"ref"`
	Kind             string         `json:"kind"`
	SourceType       string         `json:"sourceType"`
	SourceName       string         `json:"sourceName"`
	SourceSeriesName any            `json:"sourceSeriesName"`
	SourceSeason     *int           `json:"sourceSeason"`
	SourceEpisode    *int           `json:"sourceEpisode"`
	Status           string         `json:"status"`
	Reason           string         `json:"reason"`
	Target           *jsjson.Object `json:"target"`
	SeriesTitleID    any            `json:"seriesTitleId"`
	Source           *jsjson.Object `json:"source"`
	Native           *jsjson.Object `json:"native"`
	Overridable      bool           `json:"overridable"`
	Overridden       bool           `json:"overridden"`
	Mapped           bool           `json:"mapped"`
}

type historyEffect struct {
	entry    historyEntry
	item     historySourceItem
	titleID  any
	itemID   any
	apply    *historyApply
	decision any
	decided  bool
}

type historyPlan struct {
	effects []historyEffect
	binding string
	summary *jsjson.Object
	digest  string
}

type historyResolved struct {
	title, episode      media.Row
	status, reason, via string
	seriesID            any
	mapped              bool
	decision            any
	decided             bool
}

type historyPlanner struct {
	attachments, promotions bool
	scope                   *api.Scope
	resolutions             map[string]historyResolved
	episodes                map[string][]media.Row
	progress                map[any]media.Row
	prior                   map[any]media.Row
	favorites               map[any]media.Row
	mappings                map[any]media.Row
}

func historyRowsBy(s *api.Scope, key, query string, args ...any) (map[any]media.Row, error) {
	rows, err := scanRows(s, query, args...)
	if err != nil {
		return nil, err
	}
	index := make(map[any]media.Row, len(rows))
	for _, row := range rows {
		index[row[key].JS()] = row
	}
	return index, nil
}

func newHistoryPlanner(s *api.Scope, key any) (*historyPlanner, error) {
	id := s.Profile.ID
	p := &historyPlanner{scope: s, resolutions: map[string]historyResolved{}, episodes: map[string][]media.Row{}}
	var err error
	if p.progress, err = historyRowsBy(s, "item_id", "SELECT * FROM progress WHERE profile_id=?", id); err != nil {
		return nil, err
	}
	if p.favorites, err = historyRowsBy(s, "title_id", "SELECT title_id FROM favorites WHERE profile_id=?", id); err != nil {
		return nil, err
	}
	if p.prior, err = historyRowsBy(s, "item_id", "SELECT * FROM history_import_entries WHERE profile_id=? AND kind='progress' ORDER BY imported_at", id); err != nil {
		return nil, err
	}
	if p.mappings, err = historyRowsBy(s, "source_item", "SELECT source_item,episode_id FROM history_import_mappings WHERE profile_id=? AND source_key=?", id, key); err != nil {
		return nil, err
	}
	if p.attachments, err = tableExists(s, "metadata_attachments"); err != nil {
		return nil, err
	}
	p.promotions, err = tableExists(s, "media_default_promotions")
	return p, err
}

func (p *historyPlanner) resolveTitle(kind string, ids *jsjson.Object) (historyResolved, error) {
	if ids == nil {
		ids = jsjson.NewObject()
	}
	tmdb, imdb, tvdb := arrText(ids, "tmdb"), arrText(ids, "imdb"), arrText(ids, "tvdb")
	key := kind + ":" + tmdb + ":" + imdb + ":" + tvdb
	if result, ok := p.resolutions[key]; ok {
		return result, nil
	}
	result, err := p.lookupTitle(kind, tmdb, imdb, tvdb)
	if err == nil {
		p.resolutions[key] = result
	}
	return result, err
}

func (p *historyPlanner) lookupTitle(kind, tmdb, imdb, tvdb string) (historyResolved, error) {
	if tmdb == "" && imdb == "" {
		reason := "The export has no TMDB or IMDb identity for this entry."
		if tvdb != "" {
			reason = "Only a TVDB identity was exported. Lantern matches TMDB or IMDb identities."
		}
		return historyResolved{status: "unmatched", reason: reason}, nil
	}
	titles, err := scanRows(p.scope, `WITH matches(id, provider) AS (
		SELECT id, 'tmdb' FROM titles WHERE ?<>'' AND kind=? AND json_valid(external_ids) AND LOWER(CAST(json_extract(external_ids,'$.tmdb') AS TEXT))=?
		UNION SELECT title_id, 'tmdb' FROM title_metadata WHERE ?<>'' AND kind=? AND provider_id=CAST(? AS INTEGER)
		UNION SELECT id, 'imdb' FROM titles WHERE ?<>'' AND kind=? AND json_valid(external_ids) AND LOWER(CAST(json_extract(external_ids,'$.imdb') AS TEXT))=?
	)
	SELECT matches.id match_id,matches.provider,t.id,t.name,t.age_rating,t.duration FROM matches LEFT JOIN titles t ON t.id=matches.id`,
		tmdb, kind, tmdb, tmdb, kind, tmdb, imdb, kind, imdb)
	if err != nil {
		return historyResolved{}, err
	}
	unmatched := historyResolved{status: "unmatched", reason: historyNoTitle}
	if len(titles) == 0 {
		return unmatched, nil
	}
	byProvider := map[string][]media.Row{}
	for _, title := range titles {
		if title["id"].IsNull() {
			return unmatched, nil
		}
		allowed, err := p.scope.Visible(title["id"].JS(), title["age_rating"])
		if err != nil {
			return historyResolved{}, err
		}
		if !allowed {
			return unmatched, nil
		}
		provider := api.JSString(title["provider"].JS())
		byProvider[provider] = append(byProvider[provider], title)
	}
	tmdbMatches, imdbMatches := byProvider["tmdb"], byProvider["imdb"]
	if len(tmdbMatches) > 1 || len(imdbMatches) > 1 {
		return historyResolved{status: "ambiguous", reason: "This provider identity belongs to several Lantern titles."}, nil
	}
	if len(tmdbMatches) == 0 {
		return historyResolved{status: "ok", title: imdbMatches[0], via: "imdb"}, nil
	}
	if len(imdbMatches) != 0 && tmdbMatches[0]["id"].JS() != imdbMatches[0]["id"].JS() {
		return historyResolved{status: "ambiguous", reason: "The TMDB and IMDb identities point to different Lantern titles."}, nil
	}
	return historyResolved{status: "ok", title: tmdbMatches[0], via: "tmdb"}, nil
}

func historyRef(item historySourceItem, kind string) string {
	return item.Key[:24] + kind[:1]
}

func (p *historyPlanner) resolve(item historySourceItem, decisions historyDecisions) (historyResolved, error) {
	if item.Type != "episode" {
		return p.resolveTitle(item.Type, item.IDs)
	}
	if item.Series == nil {
		reason := "The export does not identify this episode’s series."
		if item.SeriesMissing {
			reason = "Include the series items (IncludeItemTypes=Series) in the upload so this episode can be identified."
		}
		return historyResolved{status: "unmatched", reason: reason}, nil
	}
	resolved, err := p.resolveTitle("series", item.Series.IDs)
	if err != nil || resolved.status != "ok" {
		return resolved, err
	}
	seriesID := api.JSString(resolved.title["id"].JS())
	list, cached := p.episodes[seriesID]
	if !cached {
		list, err = scanRows(p.scope, "SELECT id,season,number,name FROM episodes WHERE title_id=? ORDER BY season,number", seriesID)
		if err != nil {
			return historyResolved{}, err
		}
		p.episodes[seriesID] = list
	}
	resolved.decision, resolved.decided = decisions.Mappings.Get(historyRef(item, "progress"))
	mapping := resolved.decision
	if !resolved.decided {
		mapping = p.mappings[item.Key]["episode_id"].JS()
	}
	resolved.seriesID = seriesID
	review := func(reason string) (historyResolved, error) {
		resolved.status, resolved.reason = "review", reason
		return resolved, nil
	}
	if mapping != nil {
		for _, episode := range list {
			if episode["id"].JS() == mapping {
				resolved.episode, resolved.mapped = episode, true
				return resolved, nil
			}
		}
		return review("The reviewed episode mapping no longer matches this series. Choose again.")
	}
	if resolved.decided {
		return review("Choose the matching Lantern episode, or leave it out.")
	}
	if p.attachments {
		attached, err := present(p.scope.QueryRow("SELECT 1 FROM metadata_attachments WHERE title_id=?", seriesID))
		if err != nil {
			return historyResolved{}, err
		}
		if attached {
			return review("This series has a reviewed metadata attachment, but provider order may have changed since then. Choose the exact Lantern episode for this history item, or leave it out.")
		}
	}
	order, _ := item.Series.Order.(string)
	switch {
	case resolved.via != "tmdb":
		return review("The series matched by IMDb only. Confirm the episode numbering.")
	case order != "" && !strings.EqualFold(order, "aired") && !strings.EqualFold(order, "default"):
		return review(fmt.Sprintf("The source orders this series as “%s”. Confirm the episode.", order))
	case item.Season == nil || item.Episode == nil:
		return review("The export has no season and episode number for this entry.")
	case *item.Season == 0:
		return review("Special episodes are numbered differently between sources. Confirm the episode.")
	case item.EpisodeEnd != nil && *item.EpisodeEnd > *item.Episode:
		return review("This source file covers several episodes. Choose one Lantern episode.")
	}
	for _, episode := range list {
		if scanInt(episode, "season") == *item.Season && scanInt(episode, "number") == *item.Episode {
			resolved.episode = episode
			return resolved, nil
		}
	}
	loaded, err := present(p.scope.QueryRow("SELECT 1 FROM title_seasons WHERE title_id=? AND number=? AND loaded=1", seriesID, *item.Season))
	if err != nil {
		return historyResolved{}, err
	}
	if loaded {
		return review(fmt.Sprintf("Lantern has no S%d E%d for this series. Choose the episode.", *item.Season, *item.Episode))
	}
	return review(fmt.Sprintf("Lantern has not loaded season %d yet. Load it and refresh, or choose the episode.", *item.Season))
}

func (r historyResolved) target() *jsjson.Object {
	return seerrObject("titleId", r.title["id"].JS(), "titleName", r.title["name"].JS(),
		"episodeId", r.episode["id"].JS(), "season", r.episode["season"].JS(), "episode", r.episode["number"].JS(), "episodeName", r.episode["name"].JS())
}

func historyNewEffect(item historySourceItem, kind string) historyEffect {
	var seriesName any
	var runtime float64
	if item.Series != nil {
		seriesName = item.Series.Name
	}
	if item.Runtime != nil {
		runtime = *item.Runtime
	}
	return historyEffect{item: item, entry: historyEntry{
		Ref: historyRef(item, kind), Kind: kind, SourceType: item.Type, SourceName: item.Name, SourceSeriesName: seriesName,
		SourceSeason: item.Season, SourceEpisode: item.Episode, Status: "skipped",
		Source: seerrObject("completed", item.Played, "positionSeconds", item.Position, "durationSeconds", runtime,
			"playCount", item.PlayCount, "lastPlayedAt", item.LastPlayedAt, "favorite", item.Favorite),
	}}
}

func (p *historyPlanner) duration(r historyResolved, runtime *float64) (float64, bool, error) {
	if r.episode == nil {
		if runtime != nil {
			return *runtime, false, nil
		}
		row, err := firstRow(p.scope, `SELECT MAX(f.duration) d FROM files f WHERE f.title_id=? AND f.episode_id IS NULL AND f.present=1 AND f.id NOT IN (SELECT file_id FROM combined_episode_sets)`, r.title["id"].JS())
		duration := api.Number(row["d"].JS())
		if duration == 0 {
			duration = api.Number(r.title["duration"].JS())
		}
		return duration, false, err
	}
	id := r.episode["id"].JS()
	ranges, err := scanRows(p.scope, `SELECT c.timeline,s.first_frame,s.end_frame FROM episode_file_segments s
		JOIN combined_episode_sets c ON c.id=s.set_id WHERE s.episode_id=?`, id)
	if err != nil {
		return 0, false, err
	}
	parts, err := scanRows(p.scope, "SELECT timeline FROM episode_part_sets WHERE episode_id=?", id)
	if err != nil {
		return 0, false, err
	}
	ranged := len(ranges) != 0 || len(parts) != 0
	if !ranged && runtime != nil {
		return *runtime, false, nil
	}
	row, err := firstRow(p.scope, "SELECT MAX(duration) d FROM files WHERE episode_id=? AND present=1", id)
	if err != nil {
		return 0, false, err
	}
	duration := math.Max(0, api.Number(row["d"].JS()))
	for _, record := range ranges {
		value, err := api.ParseColumn(record["timeline"].JS())
		if err != nil {
			return 0, false, err
		}
		video := arrValue(value, "video")
		num, den := arrNumber(video, "fpsNum"), arrNumber(video, "fpsDen")
		duration = math.Max(duration, float64(scanInt(record, "end_frame")-scanInt(record, "first_frame"))*den/num)
	}
	for _, record := range parts {
		value, err := api.ParseColumn(record["timeline"].JS())
		if err != nil {
			return 0, false, err
		}
		if seconds := api.Number(arrValue(value, "duration")); !math.IsNaN(seconds) {
			duration = math.Max(duration, seconds)
		}
	}
	if math.IsNaN(duration) {
		duration = 0
	}
	return duration, ranged, nil
}

var historyNativeOffset = regexp.MustCompile(`[+-][0-9]{2}:[0-9]{2}$`)

func historyNewerThanNative(source any, native string) bool {
	last, isString := source.(string)
	if !isString {
		return false
	}
	if !strings.ContainsAny(native, "zZ") && !historyNativeOffset.MatchString(native) {
		native = strings.Replace(native, " ", "T", 1) + "Z"
	}
	sourceTime, sourceOK := jsdate.ParseSourceTimestamp(last)
	nativeTime, nativeOK := jsdate.ParseSourceTimestamp(native)
	return sourceOK && nativeOK && sourceTime > nativeTime
}

func (p *historyPlanner) progressEffect(item historySourceItem, r historyResolved, overrides []string) (historyEffect, error) {
	effect := historyNewEffect(item, "progress")
	entry := &effect.entry
	effect.decision, effect.decided = r.decision, r.decided
	entry.SeriesTitleID = r.seriesID
	if r.status != "ok" {
		entry.Status, entry.Reason = r.status, r.reason
		return effect, nil
	}
	effect.titleID = r.title["id"].JS()
	effect.itemID = effect.titleID
	if r.episode != nil {
		effect.itemID = r.episode["id"].JS()
	}
	entry.Target, entry.Mapped = r.target(), r.mapped
	duration, ranged, err := p.duration(r, item.Runtime)
	if err != nil {
		return effect, err
	}
	entry.Source.Set("durationSeconds", duration)
	native := p.progress[effect.itemID]
	position, completed := api.Number(native["position"].JS()), native["completed"].Truthy()
	if native != nil {
		entry.Native = seerrObject("completed", completed, "positionSeconds", position, "updatedAt", native["updated_at"].JS())
	}
	if !item.Played {
		switch {
		case ranged:
			entry.Reason = "This episode plays from a reviewed range of a combined file, so a partial position cannot be imported without exact source timeline evidence. Watched status can still be imported."
			return effect, nil
		case p.promotions:
			upgraded, err := present(p.scope.QueryRow("SELECT 1 FROM media_default_promotions WHERE title_id=? AND item_id=? LIMIT 1", effect.titleID, effect.itemID))
			if err != nil {
				return effect, err
			}
			if upgraded {
				entry.Reason = "This item has a reviewed version upgrade, but this export does not identify its file version. Its partial position cannot be assigned to a version. Watched status can still be imported; choose the matching version in Lantern to set its own saved place."
				return effect, nil
			}
		}
		if duration <= 0 {
			entry.Reason = "The runtime is unknown, so the resume position cannot be imported."
			return effect, nil
		}
		if item.Position > duration+1 {
			entry.Status, entry.Reason = "invalid", "The resume position is beyond the Lantern runtime."
			return effect, nil
		}
	}
	apply := &historyApply{kind: "progress", duration: duration, position: duration, completed: item.Played}
	if !item.Played {
		apply.position = math.Min(item.Position, duration)
	}
	earlier := p.prior[effect.itemID]
	importOwned := native != nil && earlier != nil && api.Number(native["activity_order"].JS()) == 0 &&
		completed == (earlier["completed"].Truthy()) && math.Abs(position-api.Number(earlier["position"].JS())) < 0.5
	lastPlayed, _ := item.LastPlayedAt.(string)
	switch {
	case native == nil:
		reason := "Will resume from this position."
		if apply.completed {
			reason = "Will be marked watched."
		}
		entry.Status, entry.Reason, effect.apply = "ready", reason, apply
	case completed == apply.completed && (apply.completed || math.Abs(position-apply.position) < 1):
		entry.Status, entry.Reason = "already", "Lantern already has this state."
	case importOwned:
		previous, _ := earlier["source_last_played_at"].Text()
		if lastPlayed != "" && lastPlayed > previous {
			entry.Status, entry.Reason, effect.apply = "ready", "Updates progress imported earlier with newer source state.", apply
		} else {
			entry.Status, entry.Reason = "already", "An earlier import set this item and this export is not newer."
		}
	default:
		updatedAt, _ := native["updated_at"].Text()
		entry.Overridable = historyNewerThanNative(item.LastPlayedAt, updatedAt)
		switch {
		case entry.Overridable && slices.Contains(overrides, entry.Ref):
			entry.Status, entry.Reason, entry.Overridden, effect.apply = "ready", "Replaces older Lantern progress with the newer source state.", true, apply
		case entry.Overridable:
			entry.Status, entry.Reason = "conflict", "Lantern has different progress for this profile. It is kept unless you replace it with the newer source state."
		default:
			entry.Status, entry.Reason = "conflict", "Lantern has different or newer progress for this profile. It is kept."
		}
	}
	return effect, nil
}

func (p *historyPlanner) favoriteEffect(item historySourceItem, r historyResolved) historyEffect {
	effect := historyNewEffect(item, "favorite")
	entry := &effect.entry
	switch {
	case item.Type == "episode":
		entry.Reason = "Lantern keeps favourites per title, so episode favourites are not imported."
	case r.status != "ok":
		entry.Status, entry.Reason = r.status, r.reason
	default:
		entry.Target = r.target()
		effect.titleID = r.title["id"].JS()
		effect.itemID = effect.titleID
		if p.favorites[effect.titleID] != nil {
			entry.Status, entry.Reason = "already", "Already a favourite."
		} else {
			entry.Status, entry.Reason = "ready", "Will be added to favourites. No viewing activity is recorded."
			effect.apply = &historyApply{kind: "favorite"}
		}
	}
	return effect
}

func historyResolveDuplicates(effects []historyEffect) {
	byItem := map[any][]int{}
	favorited := map[any]bool{}
	for i := range effects {
		effect := &effects[i]
		entry := &effect.entry
		if entry.Kind == "progress" && effect.itemID != nil && (entry.Status == "ready" || entry.Status == "already" || entry.Status == "conflict") {
			byItem[effect.itemID] = append(byItem[effect.itemID], i)
		}
		if entry.Kind == "favorite" && effect.apply != nil {
			if favorited[effect.titleID] {
				effect.apply = nil
				entry.Status, entry.Reason = "already", "Another entry in this export already adds this favourite."
			}
			favorited[effect.titleID] = true
		}
	}
	for _, group := range byItem {
		if len(group) < 2 {
			continue
		}
		for _, i := range group {
			effect := &effects[i]
			effect.entry.Status, effect.entry.Reason = "ambiguous", "Several entries in this export refer to the same Lantern item."
			effect.entry.Overridable, effect.entry.Overridden, effect.apply = false, false, nil
		}
	}
}

func historyEmptySummary(ignored int) *jsjson.Object {
	return seerrObject("ready", 0, "already", 0, "conflict", 0, "review", 0, "unmatched", 0, "ambiguous", 0, "invalid", 0, "skipped", 0, "ignored", ignored)
}

func planHistoryImport(s *api.Scope, row media.Row, snapshot historySnapshot, decisions historyDecisions) (historyPlan, error) {
	key := row["source_key"].JS()
	p, err := newHistoryPlanner(s, key)
	if err != nil {
		return historyPlan{}, err
	}
	binding, err := firstRow(s, "SELECT source_key FROM history_import_bindings WHERE profile_id=? AND server_key=?", s.Profile.ID, row["server_key"].JS())
	if err != nil {
		return historyPlan{}, err
	}
	plan := historyPlan{binding: "new", summary: historyEmptySummary(snapshot.Ignored)}
	if binding != nil {
		plan.binding = "blocked"
		if binding["source_key"].JS() == key {
			plan.binding = "bound"
		}
	}
	for _, item := range snapshot.Items {
		progress := item.Type != "series" && (item.Played || item.Position > 0)
		if item.Problem != nil {
			kind := "progress"
			if item.Favorite && !progress {
				kind = "favorite"
			}
			e := historyNewEffect(item, kind)
			e.entry.Status, e.entry.Reason = "invalid", api.JSString(item.Problem)
			plan.effects = append(plan.effects, e)
			continue
		}
		resolved, err := p.resolve(item, decisions)
		if err != nil {
			return historyPlan{}, err
		}
		if progress {
			effect, err := p.progressEffect(item, resolved, decisions.Overrides)
			if err != nil {
				return historyPlan{}, err
			}
			plan.effects = append(plan.effects, effect)
		}
		if item.Favorite {
			plan.effects = append(plan.effects, p.favoriteEffect(item, resolved))
		}
	}
	historyResolveDuplicates(plan.effects)
	fingerprint := make([]any, 0, len(plan.effects))
	counts := map[string]int{}
	for _, effect := range plan.effects {
		entry := effect.entry
		counts[entry.Status]++
		fingerprint = append(fingerprint, []any{entry.Ref, entry.Status, effect.titleID, effect.itemID, effect.apply.fingerprint(), entry.Overridden, entry.Mapped, effect.decision})
	}
	for status, count := range counts {
		plan.summary.Set(status, count)
	}
	plan.digest = digestText(seerrJSON([]any{row["id"].JS(), plan.binding, fingerprint}))
	return plan, nil
}
