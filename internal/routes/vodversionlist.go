package routes

import (
	"context"
	"errors"
	"slices"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/catalogue"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/store"
	"lantern/internal/vod"
)

var versionListTables = append(slices.Clone(versionProgressTables),
	store.Table{Name: "media_version_labels", Columns: []string{"file_id", "label", "edition", "note"}},
	store.Table{Name: "library_sources", Columns: []string{"id", "name"}},
)

var versionContainers = map[string]string{
	"video/mp4": "MP4", "video/x-matroska": "Matroska", "video/webm": "WebM", "video/quicktime": "QuickTime",
}

var versionEditions = map[string]string{
	"theatrical": "Theatrical", "extended": "Extended", "directors-cut": "Director’s cut", "unrated": "Unrated",
	"remastered": "Remastered", "special": "Special edition", "other": "Other edition",
}

func versionListPath(path string) bool {
	parts := strings.Split(path, "/")
	return len(parts) >= 2 && len(parts) <= 4 && parts[0] == "media-versions" && (len(parts) == 2 || parts[2] == "")
}

func versionListReady(ctx context.Context, q store.Querier) (bool, error) {
	database, ok := q.(*store.Store)
	if !ok {
		return false, nil
	}
	missing, err := database.Missing(ctx, versionListTables)
	return len(missing) == 0, err
}

type versionItem struct {
	title, item string
	episode     any
}

func versionListItem(r *api.Request) (versionItem, error) {
	title, err := versionTitle(r.Param("title"))
	if err != nil {
		return versionItem{}, err
	}
	item := versionItem{title: title, item: title}
	if episode, found := r.SearchParam("episode"); found {
		if episode == "" || jsstring.Length(episode) > 100 {
			return versionItem{}, api.Fail(400, "Choose an episode.")
		}
		item.episode, item.item = episode, episode
	}
	return item, nil
}

func (v vodRoutes) inspectVersionList(r *api.Request) (bool, error) {
	item, err := versionListItem(r)
	if err != nil {
		return false, err
	}
	err = r.Read(func(s *api.Scope) error {
		if err := versionMediaItem(s, item.title, item.episode); err != nil {
			return err
		}
		if item.episode == nil {
			return nil
		}
		rows, err := scanRows(s, `SELECT c.timeline,s.first_frame,s.end_frame
			FROM episode_file_segments s JOIN combined_episode_sets c ON c.id=s.set_id JOIN files f ON f.id=c.file_id
			WHERE s.title_id=? ORDER BY f.rowid,s.ordinal`, item.title)
		if err != nil {
			return err
		}
		for _, row := range rows {
			if _, err := readRangePlan(row); err != nil {
				return err
			}
		}
		parts, err := scanRows(s, "SELECT * FROM episode_part_sets WHERE title_id=? ORDER BY at,rowid", item.title)
		if err != nil {
			return err
		}
		for _, row := range parts {
			if _, _, _, err := readParts(row); err != nil {
				return err
			}
		}
		return nil
	})
	if errors.Is(err, api.ErrUnproven) {
		return true, nil
	}
	return false, err
}

func (v vodRoutes) listVersions(r *api.Request) (api.Response, error) {
	item, err := versionListItem(r)
	if err != nil {
		return api.Response{}, err
	}
	var result *jsjson.Object
	err = r.Read(func(s *api.Scope) error {
		if err := versionMediaItem(s, item.title, item.episode); err != nil {
			return err
		}
		var err error
		result, err = v.versionList(s, item)
		return err
	})
	return api.JSON(result), err
}

func (v vodRoutes) versionPlayables(s *api.Scope, item versionItem, resolver *media.Resolver) ([]media.Playable, error) {
	files, err := scanRows(s, "SELECT rowid,* FROM files WHERE title_id=? AND present=1 AND episode_id IS ? ORDER BY rowid", item.title, item.episode)
	if err != nil {
		return nil, err
	}
	files = slices.DeleteFunc(files, func(file media.Row) bool {
		path, _ := file["path"].Text()
		return !resolver.Readable(path)
	})
	if episode, ok := item.episode.(string); ok {
		byEpisode, err := resolver.EpisodePlayables(item.title, files)
		return byEpisode[episode], err
	}
	var versions []media.Playable
	for _, row := range files {
		fileID, _ := row["id"].Text()
		path, _ := row["path"].Text()
		allowed, err := resolver.WholeFileAllowed(fileID, path)
		if err != nil {
			return nil, err
		}
		if allowed {
			versions = append(versions, media.Playable{Kind: "file", FileID: fileID, VersionKey: "file:" + fileID, Duration: numberOrZero(row["duration"].JS())})
		}
	}
	return versions, nil
}

func (v vodRoutes) versionList(s *api.Scope, item versionItem) (*jsjson.Object, error) {
	resolver := media.NewPointResolver(v.media, s)
	versions, err := v.versionPlayables(s, item, resolver)
	if err != nil {
		return nil, err
	}
	model, err := catalogue.NewModel(s, v.media)
	if err != nil {
		return nil, err
	}
	versions, err = model.VersionOrder(item.title, item.episode, versions)
	if err != nil {
		return nil, err
	}
	files := make(map[string]media.Row, len(versions))
	kept := versions[:0]
	for _, entry := range versions {
		file, err := firstRow(s, "SELECT * FROM files WHERE id=?", entry.FileID)
		if err != nil {
			return nil, err
		}
		allowed, err := v.fileAllowed(s, file)
		if err != nil {
			return nil, err
		}
		if allowed && entry.Kind == "parts" {
			allowed, err = v.versionPartsAllowed(s, entry.PartsID)
			if err != nil {
				return nil, err
			}
		}
		if allowed {
			files[entry.FileID] = file
			kept = append(kept, entry)
		}
	}
	versions = kept
	ordinary, rows, err := versionListProgress(s, item)
	if err != nil {
		return nil, err
	}
	var primary media.Playable
	if len(versions) > 0 {
		primary = versions[0]
	}
	legacy := ordinary != nil && (len(rows) == 0 || api.Number(ordinary["activity_order"].JS()) > api.Number(rows[0]["progress_order"].JS()))
	legacyKey, released, err := model.VersionResume(item.title, item.item, ordinary, rows, legacy)
	if err != nil {
		return nil, err
	}
	remembered := ""
	if legacy {
		if legacyKey == "" {
			legacyKey = primary.VersionKey
		}
		remembered = legacyKey
	} else if len(rows) > 0 {
		remembered, _ = rows[0]["version_key"].Text()
	}
	if released[remembered] {
		remembered = primary.VersionKey
	}
	selected := primary
	if index := slices.IndexFunc(versions, func(entry media.Playable) bool { return entry.VersionKey == remembered }); index >= 0 {
		selected = versions[index]
	}
	payload := make([]*jsjson.Object, 0, len(versions))
	for index, entry := range versions {
		var progress media.Row
		basis := "none"
		if legacy {
			if entry.Kind == "file" && entry.VersionKey == legacyKey {
				basis, progress = "legacy", ordinary
			}
		} else if i := slices.IndexFunc(rows, func(row media.Row) bool { return jsEqual(row["version_key"], entry.VersionKey) }); i >= 0 {
			basis, progress = "version", rows[i]
		}
		version, err := v.versionDTO(s, resolver, item, entry, files[entry.FileID], progress, basis, index+1, index == 0, entry.VersionKey == selected.VersionKey)
		if err != nil {
			return nil, err
		}
		payload = append(payload, version)
	}
	result := jsjson.NewObject()
	result.Set("titleId", item.title)
	result.Set("episodeId", item.episode)
	result.Set("itemId", item.item)
	result.Set("versions", payload)
	result.Set("defaultFileId", wholeVersionFile(primary))
	result.Set("selectedFileId", wholeVersionFile(selected))
	result.Set("defaultVersionKey", nullText(primary.VersionKey))
	result.Set("selectedVersionKey", nullText(selected.VersionKey))
	result.Set("selectionUnavailable", remembered != "" && !slices.ContainsFunc(versions, func(entry media.Playable) bool { return entry.VersionKey == remembered }))
	return result, nil
}

func wholeVersionFile(entry media.Playable) any {
	if entry.Kind == "file" {
		return entry.FileID
	}
	return nil
}

func (v vodRoutes) versionPartsAllowed(s *api.Scope, partsID string) (bool, error) {
	rows, err := scanRows(s, `SELECT f.library_id FROM episode_part_members m JOIN files f ON f.id=m.file_id
		WHERE m.set_id=? ORDER BY m.ordinal`, partsID)
	if err != nil {
		return false, err
	}
	for _, row := range rows {
		allowed, err := v.fileAllowed(s, row)
		if err != nil || !allowed {
			return false, err
		}
	}
	return true, nil
}

func versionListProgress(s *api.Scope, item versionItem) (media.Row, []media.Row, error) {
	ordinary, err := firstRow(s, `SELECT position,duration,completed,activity_order FROM progress
		WHERE profile_id=? AND title_id=? AND item_id=?`, s.Profile.ID, item.title, item.item)
	if err != nil {
		return nil, nil, err
	}
	var rows []media.Row
	prefixes := [...]string{"file:", "segment:", "parts:"}
	for kind, spec := range versionProgressSpecs {
		query := "SELECT ?||" + spec.key + " version_key,position,duration,completed,progress_order FROM " + spec.progress +
			" WHERE profile_id=? AND title_id=? AND item_id=? ORDER BY rowid"
		result, err := scanRows(s, query, prefixes[kind], s.Profile.ID, item.title, item.item)
		if err != nil {
			return nil, nil, err
		}
		rows = append(rows, result...)
	}
	slices.SortStableFunc(rows, func(a, b media.Row) int {
		difference := api.Number(b["progress_order"].JS()) - api.Number(a["progress_order"].JS())
		if difference < 0 {
			return -1
		}
		if difference > 0 {
			return 1
		}
		return 0
	})
	return ordinary, rows, nil
}

func (v vodRoutes) versionDTO(s *api.Scope, resolver *media.Resolver, item versionItem, entry media.Playable, file, saved media.Row, basis string, ordinal int, primary, selected bool) (*jsjson.Object, error) {
	version := jsjson.NewObject()
	version.Set("fileId", entry.FileID)
	version.Set("sourceKind", entry.Kind)
	version.Set("segmentId", entry.SegmentID)
	var bounds, size, containerSize any
	modes := []string{"auto"}
	if entry.Kind == "parts" {
		set, err := lookupParts(s, entry.PartsID, playbackExpectation{title: item.title, episode: item.episode})
		if err != nil {
			return nil, err
		}
		timeline, _, _, err := readParts(set)
		if err != nil {
			return nil, err
		}
		digest, _ := set["timeline_digest"].Text()
		facts := jsjson.NewObject()
		facts.Set("contract", float64(vod.PartsContract))
		facts.Set("count", float64(len(timeline.Members)))
		facts.Set("digest", digest[:32])
		version.Set("partsId", entry.PartsID)
		version.Set("parts", facts)
	} else {
		path, _ := file["path"].Text()
		if path, err := resolver.MediaPath(path); err == nil {
			if info, err := statPath(path); err == nil {
				size = float64(info.Size)
			}
		}
		if entry.Kind == "segment" {
			segmentID, _ := entry.SegmentID.(string)
			row, err := rangeRows(s, entry.FileID, playbackExpectation{title: item.title, episode: item.episode, segment: segmentID})
			if err != nil {
				return nil, err
			}
			plan, err := readRangePlan(row)
			if err != nil {
				return nil, err
			}
			limits := jsjson.NewObject()
			limits.Set("start", plan.Timeline.ClockTime(float64(plan.First)))
			limits.Set("end", plan.Timeline.ClockTime(float64(plan.End)))
			bounds, containerSize, size = limits, size, nil
		} else {
			modes = append(modes, "direct", "remux")
		}
	}
	version.Set("versionKey", entry.VersionKey)
	version.Set("allowedModes", modes)
	version.Set("range", bounds)
	version.Set("ordinal", float64(ordinal))
	label, err := firstRow(s, "SELECT label,edition,note FROM media_version_labels WHERE file_id=?", entry.FileID)
	if err != nil {
		return nil, err
	}
	labelText, _ := label["label"].Text()
	edition, _ := label["edition"].Text()
	editionName := versionEditions[edition]
	if editionName == "" {
		edition = ""
	}
	version.Set("label", label["label"].JS())
	version.Set("edition", nullText(edition))
	version.Set("note", label["note"].JS())
	version.Set("reviewed", labelText != "" || editionName != "")
	display := labelText
	if display == "" {
		display = editionName
	}
	if display == "" {
		display = "Version " + strconv.Itoa(ordinal)
	}
	version.Set("displayName", display)
	version.Set("isDefault", primary)
	version.Set("selected", selected)
	version.Set("duration", entry.Duration)
	version.Set("resolution", file["resolution"].JS())
	mime, _ := file["mime"].Text()
	container := versionContainers[mime]
	if container == "" {
		container = "Video file"
	}
	version.Set("container", container)
	version.Set("sizeBytes", size)
	version.Set("containerSizeBytes", containerSize)
	origin, _ := file["source"].Text()
	if origin != "library" && origin != "download" && origin != "demo" {
		origin = "other"
	}
	version.Set("origin", origin)
	library, err := firstRow(s, "SELECT name FROM library_sources WHERE id=?", file["library_id"].JS())
	if err != nil {
		return nil, err
	}
	version.Set("libraryName", library["name"].JS())
	entries := []*jsjson.Object{}
	if entry.Kind == "file" {
		rows, err := scanRows(s, "SELECT id,language,label,path FROM subtitles WHERE file_id=? ORDER BY rowid", entry.FileID)
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			path, _ := row["path"].Text()
			if !resolver.Readable(path) {
				continue
			}
			caption := jsjson.NewObject()
			for _, key := range []string{"id", "language", "label"} {
				caption.Set(key, row[key].JS())
			}
			entries = append(entries, caption)
		}
	}
	version.Set("subtitles", entries)
	resume := jsjson.NewObject()
	var position, duration any = 0.0, 0.0
	if saved != nil {
		position, duration = saved["position"].JS(), saved["duration"].JS()
		if basis == "legacy" {
			position, duration = api.Number(position), api.Number(duration)
		}
	}
	resume.Set("position", position)
	resume.Set("duration", duration)
	resume.Set("completed", saved["completed"].Truthy())
	resume.Set("basis", basis)
	version.Set("resume", resume)
	return version, nil
}

func nullText(value string) any {
	if value == "" {
		return nil
	}
	return value
}
