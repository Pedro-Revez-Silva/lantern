package routes

import (
	"database/sql"
	"errors"
	"math"
	"os"
	"regexp"
	"slices"
	"strconv"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/store"
)

var jellyfinContainers = map[string]string{
	"video/mp4": "mp4", "video/x-m4v": "mp4", "video/quicktime": "mov", "video/webm": "webm",
	"video/x-matroska": "mkv", "video/mp2t": "ts", "video/x-msvideo": "avi",
}

var jellyfinEditionNames = map[string]string{
	"theatrical": "Theatrical", "extended": "Extended", "directors-cut": "Director’s cut",
	"unrated": "Unrated", "remastered": "Remastered", "special": "Special edition", "other": "Other edition",
}

var jellyfinResolution = regexp.MustCompile(`^([0-9]+)p$`)

type jellyfinMediaSource struct {
	versionID string
	duration  float64
	dto       jellyfinRow
}

func (c *jellyfinCall) addMediaSources(s *api.Scope, item jellyfinRow, ref jellyfinRef) error {
	id, _ := item["Id"].(string)
	if c.vod != nil && c.vod.runner != nil {
		listed, err := c.playbackItem(s, id)
		var problem *api.Error
		if err != nil && !errors.As(err, &problem) {
			return err
		}
		item["MediaSources"] = jellyfinVersionSources(listed.sources)
		return nil
	}
	sources, err := c.ordinaryMediaSources(s, ref, id)
	if err != nil {
		return err
	}
	item["MediaSources"] = jellyfinSourceDTOs(sources)
	return nil
}

func jellyfinSourceDTOs(sources []jellyfinMediaSource) []any {
	dtos := make([]any, 0, len(sources))
	for _, source := range sources {
		dtos = append(dtos, source.dto)
	}
	return dtos
}

func (c *jellyfinCall) ordinaryMediaSources(s *api.Scope, ref jellyfinRef, itemID string) ([]jellyfinMediaSource, error) {
	title, episode := ref.native, any(nil)
	if ref.kind == "episode" {
		id, err := jellyfinEpisodeTitle(s, ref.native)
		if err != nil {
			return nil, err
		}
		title, episode = id, ref.native
	}
	ordinary, err := jellyfinOrdinaryProgress(s, []string{ref.native})
	if err != nil {
		return nil, err
	}
	if !ordinary {
		return nil, api.ErrUnproven
	}
	labels, err := jellyfinTableExists(s, "media_version_labels")
	if err != nil {
		return nil, err
	}
	if !labels {
		return nil, api.ErrUnproven
	}
	fileScope, args, err := jellyfinFileScope(s)
	if err != nil {
		return nil, err
	}
	rows, err := scanAll(s, `SELECT f.*,l.label,l.edition FROM files f LEFT JOIN media_version_labels l ON l.file_id=f.id
		WHERE f.title_id=? AND f.present=1 AND f.episode_id IS ? AND `+fileScope+" ORDER BY f.rowid",
		append([]any{title, episode}, args...)...)
	if err != nil {
		return nil, err
	}
	resolver := media.NewResolver(c.mediaOptions, s)
	resolver.Prepare([]string{title})
	sources := []jellyfinMediaSource{}
	for _, row := range rows {
		fileID, path := rowText(row, "id"), rowText(row, "path")
		whole, err := resolver.WholeFileAllowed(fileID, path)
		if err != nil {
			return nil, err
		}
		if !whole {
			continue
		}
		actual, err := resolver.MediaPath(path)
		if err != nil {
			var known *media.Refusal
			if errors.As(err, &known) {
				continue
			}
			return nil, err
		}
		versionID, err := c.aliases.id(s, "media-source", fileID)
		if err != nil {
			return nil, err
		}
		id := versionID
		if len(sources) == 0 {
			id = itemID
		}
		sources = append(sources, jellyfinMediaSource{
			versionID: versionID, duration: api.Number(row["duration"].JS()),
			dto: jellyfinSource(id, row, actual, len(sources)+1),
		})
	}
	return sources, nil
}

func jellyfinSource(id string, row media.Row, actual string, ordinal int) jellyfinRow {
	name := rowText(row, "label")
	if name == "" {
		name = jellyfinEditionNames[rowText(row, "edition")]
	}
	if name == "" {
		name = "Version " + strconv.Itoa(ordinal)
	}
	container := jellyfinContainers[rowText(row, "mime")]
	if container == "" {
		container = "mkv"
	}
	streams := []any{}
	if matches := jellyfinResolution.FindStringSubmatch(rowText(row, "resolution")); matches != nil {
		height := api.Number(matches[1])
		if height > 0 {
			streams = append(streams, jellyfinRow{
				"IsInterlaced": false, "IsDefault": true, "IsForced": false, "IsHearingImpaired": false,
				"IsExternal": false, "IsTextSubtitleStream": false, "SupportsExternalStream": false,
				"Type": "Video", "Index": 0, "Height": height, "Width": math.Floor(height*16/9 + 0.5),
			})
		}
	}
	source := jellyfinRow{
		"Protocol": "File", "Id": id, "Type": "Default", "Container": container, "Name": name, "IsRemote": false, "ETag": id,
		"ReadAtNativeFramerate": false, "IgnoreDts": false, "IgnoreIndex": false, "GenPtsInput": false, "SupportsDirectPlay": true,
		"SupportsDirectStream": false, "SupportsTranscoding": true, "IsInfiniteStream": false, "RequiresOpening": false,
		"RequiresClosing": false, "RequiresLooping": false, "SupportsProbing": true, "TranscodingSubProtocol": "http",
		"HasSegments": false, "VideoType": "VideoFile", "MediaStreams": streams, "MediaAttachments": []any{}, "RequiredHttpHeaders": jellyfinRow{},
	}
	if info, err := os.Stat(actual); err == nil {
		source["Size"] = info.Size()
	}
	if duration := api.Number(row["duration"].JS()); duration > 0 {
		source["RunTimeTicks"] = math.Floor(duration*jellyfinTicks + 0.5)
	}
	return source
}

func (h jellyfinRoutes) alternateMediaItem(c *jellyfinCall, s *api.Scope, file, versionID string) (jellyfinRow, error) {
	missing := api.Fail(404, "Item not found.")
	fileScope, args, err := jellyfinFileScope(s)
	if err != nil {
		return nil, err
	}
	var title string
	var episode sql.NullString
	err = s.QueryRow("SELECT f.title_id,f.episode_id FROM files f WHERE f.id=? AND f.present=1 AND "+fileScope,
		append([]any{file}, args...)...).Scan(&title, &episode)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, missing
	}
	if err != nil {
		return nil, err
	}
	ref := jellyfinRef{"movie", title}
	if episode.Valid {
		ref = jellyfinRef{"episode", episode.String}
	}
	base, err := h.itemFor(c, s, ref)
	if err != nil {
		var problem *api.Error
		if errors.As(err, &problem) && problem.Status == 404 {
			return nil, missing
		}
		return nil, err
	}
	c.visibleTarget = true
	item := base.(jellyfinRow)
	itemID, _ := item["Id"].(string)
	sources, err := c.ordinaryMediaSources(s, ref, itemID)
	if err != nil {
		return nil, err
	}
	index := slices.IndexFunc(sources, func(source jellyfinMediaSource) bool { return source.versionID == versionID })
	if index < 0 {
		return nil, missing
	}
	if ref.kind == "movie" {
		if err := c.addCredits(s, item, title); err != nil {
			return nil, err
		}
	}
	selected := sources[index]
	selected.dto["Id"], selected.dto["ETag"] = versionID, versionID
	sources = append([]jellyfinMediaSource{selected}, slices.Delete(sources, index, index+1)...)
	item["Id"], item["MediaSources"] = versionID, jellyfinSourceDTOs(sources)
	delete(item, "RunTimeTicks")
	if ticks, found := selected.dto["RunTimeTicks"]; found {
		item["RunTimeTicks"] = ticks
	}
	data := item["UserData"].(jellyfinRow)
	data["ItemId"], data["Key"] = versionID, versionID
	delete(data, "PlayedPercentage")
	position := 0.0
	if index == 0 {
		var stored store.Value
		err := s.QueryRow(`SELECT position FROM progress
			WHERE profile_id=? AND item_id=? AND title_id=? AND completed=0`,
			s.Profile.ID, ref.native, title).Scan(&stored)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
		position = api.Number(stored.JS())
	}
	data["PlaybackPositionTicks"] = math.Floor(position*jellyfinTicks + 0.5)
	if position > 0 && selected.duration > 0 {
		data["PlayedPercentage"] = min(100, (position/selected.duration)*100)
	}
	return item, nil
}

func jellyfinVersionsReady(s *api.Scope) error {
	names := make([]string, 0, len(versionListTables))
	for _, table := range versionListTables {
		names = append(names, table.Name)
	}
	encoded, err := jsjson.Marshal(names)
	if err != nil {
		return err
	}
	var found bool
	err = s.QueryRow(`SELECT NOT EXISTS (SELECT value FROM json_each(?) EXCEPT SELECT name FROM sqlite_schema WHERE type='table')`, string(encoded)).Scan(&found)
	if err == nil && !found {
		return api.ErrUnproven
	}
	return err
}

func jellyfinVersionSources(sources []jellyfinPlaySource) []any {
	items := make([]any, 0, len(sources))
	for _, source := range sources {
		entry := source.entry
		container, protocol := source.container, "http"
		auto := container == ""
		if auto {
			container, protocol = "ts", "hls"
		}
		streams := []any{}
		if parts := jellyfinResolution.FindStringSubmatch(jellyfinString(jellyfinObjectValue(entry, "resolution"))); parts != nil {
			if height := api.Number(parts[1]); height > 0 {
				stream := jellyfinStreamFields("Video", 0)
				stream["Height"], stream["Width"], stream["IsDefault"] = height, math.Floor(height*16/9+0.5), true
				streams = append(streams, stream)
			}
		}
		data := jellyfinRow{"Protocol": "File", "Id": source.id, "Type": "Default", "Container": container,
			"Name": jellyfinObjectValue(entry, "displayName"), "IsRemote": false, "ETag": source.id, "ReadAtNativeFramerate": false,
			"IgnoreDts": false, "IgnoreIndex": false, "GenPtsInput": false, "SupportsDirectPlay": !auto, "SupportsDirectStream": false,
			"SupportsTranscoding": true, "IsInfiniteStream": false, "RequiresOpening": false, "RequiresClosing": false,
			"RequiresLooping": false, "SupportsProbing": true, "TranscodingSubProtocol": protocol, "HasSegments": false,
			"VideoType": "VideoFile", "MediaStreams": streams, "MediaAttachments": []any{}, "RequiredHttpHeaders": jellyfinRow{}}
		if duration := api.Number(jellyfinObjectValue(entry, "duration")); duration > 0 {
			data["RunTimeTicks"] = math.Floor(duration*jellyfinTicks + 0.5)
		}
		if size := jellyfinObjectValue(entry, "sizeBytes"); size != nil {
			data["Size"] = size
		}
		items = append(items, data)
	}
	return items
}

func (h jellyfinRoutes) jellyfinVersionDetail(c *jellyfinCall, s *api.Scope, id string) (jellyfinRow, error) {
	listed, err := c.playbackItem(s, id)
	if err != nil {
		return nil, err
	}
	if len(listed.sources) == 0 {
		return nil, api.Fail(404, "Item not found.")
	}
	c.visibleTarget = true
	record, err := h.itemFor(c, s, listed.ref)
	if err != nil {
		return nil, err
	}
	item := record.(jellyfinRow)
	if listed.ref.kind == "movie" {
		if err := c.addCredits(s, item, listed.ref.native); err != nil {
			return nil, err
		}
	}
	item["Id"], item["MediaSources"] = listed.id, jellyfinVersionSources(listed.sources)
	chosen := listed.sources[0].entry
	duration := api.Number(jellyfinObjectValue(chosen, "duration"))
	delete(item, "RunTimeTicks")
	if duration > 0 {
		item["RunTimeTicks"] = math.Floor(duration*jellyfinTicks + 0.5)
	}
	resume := jellyfinObjectValue(chosen, "resume")
	position := api.Number(jellyfinObjectValue(resume, "position"))
	if jellyfinObjectValue(resume, "completed") == true {
		position = 0
	}
	data := item["UserData"].(jellyfinRow)
	data["ItemId"], data["Key"] = listed.id, listed.id
	data["PlaybackPositionTicks"] = math.Floor(position*jellyfinTicks + 0.5)
	delete(data, "PlayedPercentage")
	if position > 0 && duration > 0 {
		data["PlayedPercentage"] = min(100, (position/duration)*100)
	}
	return item, nil
}
