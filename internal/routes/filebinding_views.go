package routes

import (
	"cmp"
	"fmt"
	"slices"
	"strings"
	"syscall"

	"lantern/internal/api"
	"lantern/internal/catalogue"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/media"
)

type bindingItem struct {
	TitleID     any `json:"titleId"`
	TitleName   any `json:"titleName"`
	Kind        any `json:"kind"`
	EpisodeID   any `json:"episodeId"`
	Season      any `json:"season"`
	Number      any `json:"number"`
	EpisodeName any `json:"episodeName"`
}

func (v bindingView) item(title, episode any, visible bool) (*bindingItem, error) {
	var row media.Row
	var err error
	if visible {
		row, err = v.visibleTitle(title)
	} else {
		row, err = firstRow(v, "SELECT id,name,kind FROM titles WHERE id=?", title)
	}
	if err != nil || row == nil {
		return nil, err
	}
	var child media.Row
	if episode != nil {
		child, err = firstRow(v, "SELECT id,season,number,name FROM episodes WHERE id=? AND title_id=?", episode, title)
		if err != nil || child == nil {
			return nil, err
		}
	}
	return &bindingItem{row["id"].JS(), row["name"].JS(), row["kind"].JS(), child["id"].JS(), child["season"].JS(), child["number"].JS(), child["name"].JS()}, nil
}

type bindingHistory struct {
	ID        any          `json:"id"`
	Action    any          `json:"action"`
	Revision  any          `json:"revision"`
	At        any          `json:"at"`
	ActorName any          `json:"actorName"`
	From      *bindingItem `json:"from"`
	To        *bindingItem `json:"to"`
	Note      any          `json:"note"`
}

func (v bindingView) history(id any) ([]bindingHistory, error) {
	rows, err := scanRows(v, `SELECT c.*,p.name actor_name FROM file_binding_corrections c LEFT JOIN profiles p ON p.id=c.actor_id
		WHERE c.file_id=? ORDER BY c.revision DESC,c.at DESC LIMIT 20`, id)
	out := make([]bindingHistory, 0, len(rows))
	for _, row := range rows {
		from, err := v.item(row["from_title_id"].JS(), row["from_episode_id"].JS(), true)
		if err != nil {
			return nil, err
		}
		to, err := v.item(row["to_title_id"].JS(), row["to_episode_id"].JS(), true)
		if err != nil {
			return nil, err
		}
		out = append(out, bindingHistory{row["id"].JS(), row["action"].JS(), row["revision"].JS(), row["at"].JS(), row["actor_name"].JS(), from, to, row["note"].JS()})
	}
	return out, err
}

func (v bindingView) promotions(title any) ([]media.Row, error) {
	table, err := v.resolver.Table("media_default_promotions")
	if err != nil || !table {
		return nil, err
	}
	return scanRows(v, "SELECT * FROM media_default_promotions WHERE title_id=? ORDER BY at DESC,rowid DESC", title)
}

func (v bindingView) readable(title, episode any) ([]media.Row, error) {
	rows, err := scanRows(v, "SELECT rowid rid,id,path FROM files WHERE title_id=? AND episode_id IS ? AND present=1 ORDER BY rowid", title, episode)
	if err != nil {
		return nil, err
	}
	return slices.DeleteFunc(rows, func(row media.Row) bool { return !v.resolver.Readable(scanText(row, "path")) }), nil
}

func (v bindingView) label(id any) (media.Row, error) {
	table, err := v.resolver.Table("media_version_labels")
	if err != nil || !table {
		return nil, err
	}
	return firstRow(v, "SELECT label,edition,revision FROM media_version_labels WHERE file_id=?", id)
}

type bindingFileFacts struct {
	DisplayName any    `json:"displayName"`
	Duration    any    `json:"duration"`
	Resolution  any    `json:"resolution"`
	Container   string `json:"container"`
	SizeBytes   any    `json:"sizeBytes"`
	Origin      string `json:"origin"`
	LibraryName any    `json:"libraryName"`
}

func (v bindingView) summary(file media.Row, available bool) (bindingFileFacts, any, any, error) {
	id, title, episode := file["id"].JS(), file["title_id"].JS(), file["episode_id"].JS()
	label, err := v.label(id)
	if err != nil {
		return bindingFileFacts{}, nil, nil, err
	}
	versions, err := v.readable(title, episode)
	if err != nil {
		return bindingFileFacts{}, nil, nil, err
	}
	promotions, err := v.promotions(title)
	if err != nil {
		return bindingFileFacts{}, nil, nil, err
	}
	versions = catalogue.PreferUpgraded(promotions, episode, versions)
	ordinal := slices.IndexFunc(versions, func(row media.Row) bool { return numberingEqual(row["id"].JS(), id) }) + 1
	display := label["label"].JS()
	var edition any
	editionKey := scanText(label, "edition")
	if known := versionEditions[editionKey]; known != "" {
		edition = editionKey
		if !label["label"].Truthy() {
			display = known
		}
	}
	if !numberingTruthy(display) {
		display = fmt.Sprintf("Version %d", max(1, ordinal))
	}
	container := versionContainers[scanText(file, "mime")]
	if container == "" {
		container = "Video file"
	}
	var size any
	if available {
		var info syscall.Stat_t
		if syscall.Lstat(scanText(file, "path"), &info) == nil {
			size = info.Size
		}
	}
	origin := scanText(file, "source")
	if origin != "library" && origin != "download" && origin != "demo" {
		origin = "other"
	}
	lib, err := firstRow(v, "SELECT name FROM library_sources WHERE id=?", file["library_id"].JS())
	duration := api.Number(file["duration"].JS())
	if duration != duration {
		duration = 0
	}
	return bindingFileFacts{display, duration, file["resolution"].JS(), container, size, origin, lib["name"].JS()}, label["label"].JS(), edition, err
}

type bindingSourceDTO struct {
	FileID      any          `json:"fileId"`
	Available   bool         `json:"available"`
	Unavailable any          `json:"unavailable"`
	Current     *bindingItem `json:"current"`
	Revision    int          `json:"revision"`
	bindingFileFacts
	Label            any              `json:"label"`
	Edition          any              `json:"edition"`
	SidecarSubtitles int              `json:"sidecarSubtitles"`
	History          []bindingHistory `json:"history"`
}

func (v bindingView) sources(titleID string) (any, error) {
	title, err := v.visibleTitle(titleID)
	if err != nil {
		return nil, err
	}
	if title == nil {
		return nil, api.Fail(404, bindingTitleUnavailable)
	}
	rows, err := scanRows(v, "SELECT * FROM files WHERE title_id=? ORDER BY rowid", titleID)
	if err != nil {
		return nil, err
	}
	files := make([]bindingSourceDTO, 0, len(rows))
	for _, row := range rows {
		id := row["id"].JS()
		_, reason, err := v.inspect(row)
		if err != nil {
			return nil, err
		}
		facts, label, edition, err := v.summary(row, reason == "")
		if err != nil {
			return nil, err
		}
		item, err := v.item(titleID, row["episode_id"].JS(), false)
		if err != nil {
			return nil, err
		}
		revision, err := bindingRevision(v, id)
		if err != nil {
			return nil, err
		}
		count, err := bindingCount(v, "SELECT COUNT(*) n FROM subtitles WHERE file_id=?", id)
		if err != nil {
			return nil, err
		}
		history, err := v.history(id)
		if err != nil {
			return nil, err
		}
		var unavailable any
		if reason != "" {
			unavailable = reason
		}
		files = append(files, bindingSourceDTO{id, reason == "", unavailable, item, scanInt(revision, "revision"), facts, label, edition, count, history})
	}
	return bindingObject("titleId", titleID, "titleName", title["name"].JS(), "kind", title["kind"].JS(), "files", files), nil
}

type bindingTargetTitle struct {
	ID            any `json:"id"`
	Name          any `json:"name"`
	Kind          any `json:"kind"`
	Year          any `json:"year"`
	KnownEpisodes int `json:"knownEpisodes"`
}

func (v bindingView) targetTitle(row media.Row) (bindingTargetTitle, error) {
	id, kind := row["id"].JS(), row["kind"].JS()
	var count int
	var err error
	if kind == "series" {
		count, err = bindingCount(v, "SELECT COUNT(*) n FROM episodes WHERE title_id=?", id)
	}
	return bindingTargetTitle{id, row["name"].JS(), kind, row["year"].JS(), count}, err
}

func (v bindingView) search(query string) (any, error) {
	needle := jsunicode.ToLower(jsstring.Trim(jsunicode.NFKC(query)))
	titles := []bindingTargetTitle{}
	if needle == "" {
		return bindingObject("titles", titles), nil
	}
	clause, args, err := v.TitleScopeSQL("t")
	if err != nil {
		return nil, err
	}
	rows, err := scanRows(v, "SELECT t.* FROM titles t WHERE "+clause+" ORDER BY name COLLATE NOCASE,year,id", args...)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		if !v.AgeAllows(row["age_rating"]) || !strings.Contains(catalogue.LibraryNameKey(scanText(row, "name")), needle) {
			continue
		}
		title, err := v.targetTitle(row)
		if err != nil {
			return nil, err
		}
		titles = append(titles, title)
		if len(titles) == 20 {
			break
		}
	}
	return bindingObject("titles", titles), nil
}

type bindingTargetEpisode struct {
	ID       any `json:"id"`
	Season   any `json:"season"`
	Number   any `json:"number"`
	Name     any `json:"name"`
	Versions int `json:"versions"`
}

type bindingTargetSeason struct {
	Number       int                    `json:"number"`
	Name         string                 `json:"name"`
	EpisodeCount int                    `json:"episodeCount"`
	Loaded       bool                   `json:"loaded"`
	Episodes     []bindingTargetEpisode `json:"episodes"`
}

func (v bindingView) target(id string) (any, error) {
	title, err := v.visibleTitle(id)
	if err != nil {
		return nil, err
	}
	if title == nil {
		return nil, api.Fail(404, bindingTitleUnavailable)
	}
	summary, err := v.targetTitle(title)
	if err != nil {
		return nil, err
	}
	if summary.Kind != "series" {
		versions, err := v.readable(id, nil)
		return bindingObject("title", summary, "versions", len(versions), "seasons", []bindingTargetSeason{}), err
	}
	seasons, err := v.seasons(id)
	return bindingObject("title", summary, "versions", 0, "seasons", seasons), err
}

func (v bindingView) seasons(title string) ([]bindingTargetSeason, error) {
	stored, err := scanRows(v, "SELECT * FROM title_seasons WHERE title_id=? ORDER BY number", title)
	if err != nil {
		return nil, err
	}
	episodes, err := scanRows(v, "SELECT * FROM episodes WHERE title_id=? ORDER BY season,number,id", title)
	if err != nil {
		return nil, err
	}
	metadata := map[int]media.Row{}
	bySeason := map[int][]bindingTargetEpisode{}
	for _, row := range stored {
		season := scanInt(row, "number")
		metadata[season], bySeason[season] = row, []bindingTargetEpisode{}
	}
	for _, row := range episodes {
		season, id := scanInt(row, "season"), row["id"].JS()
		versions, err := v.readable(title, id)
		if err != nil {
			return nil, err
		}
		bySeason[season] = append(bySeason[season], bindingTargetEpisode{id, row["season"].JS(), row["number"].JS(), row["name"].JS(), len(versions)})
	}
	out := make([]bindingTargetSeason, 0, len(bySeason))
	for season, entries := range bySeason {
		row := metadata[season]
		count := scanInt(row, "episode_count")
		name := scanText(row, "name")
		if name == "" {
			name = fmt.Sprintf("Season %d", season)
			if season == 0 {
				name = "Specials"
			}
		}
		out = append(out, bindingTargetSeason{season, name, max(count, len(entries)), row == nil || row["loaded"].Truthy() && len(entries) >= count, entries})
	}
	slices.SortFunc(out, func(a, b bindingTargetSeason) int { return cmp.Compare(a.Number, b.Number) })
	return out, nil
}

func (v bindingView) resolveTarget(titleID, episodeID any) (media.Row, media.Row, error) {
	title, err := v.visibleTitle(titleID)
	if err != nil {
		return nil, nil, err
	}
	if title == nil {
		return nil, nil, api.Fail(404, "Choose an existing title available to this profile.")
	}
	if scanText(title, "kind") != "series" {
		if numberingTruthy(episodeID) {
			return nil, nil, api.Fail(400, "A film has no episodes. Choose the film itself.")
		}
		return title, nil, nil
	}
	if !numberingTruthy(episodeID) {
		return nil, nil, api.Fail(400, "Choose the exact episode of this series.")
	}
	row, err := firstRow(v, "SELECT * FROM episodes WHERE id=? AND title_id=?", episodeID, titleID)
	if err != nil {
		return nil, nil, err
	}
	if row == nil {
		return nil, nil, api.Fail(404, "This episode is not part of the chosen series.")
	}
	return title, row, nil
}
