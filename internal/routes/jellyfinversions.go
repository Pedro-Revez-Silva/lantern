package routes

import (
	"errors"
	"math"
	"os"
	"regexp"
	"strconv"

	"lantern/internal/api"
	"lantern/internal/media"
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

func (c *jellyfinCall) addMediaSources(s *api.Scope, item jellyfinRow, ref jellyfinRef) error {
	title, episode := ref.native, any(nil)
	if ref.kind == "episode" {
		id, err := jellyfinEpisodeTitle(s, ref.native)
		if err != nil {
			return err
		}
		title, episode = id, ref.native
	}
	ordinary, err := jellyfinOrdinaryProgress(s, []string{ref.native})
	if err != nil {
		return err
	}
	if !ordinary {
		return api.ErrUnproven
	}
	labels, err := jellyfinTableExists(s, "media_version_labels")
	if err != nil {
		return err
	}
	if !labels {
		return api.ErrUnproven
	}
	fileScope, args, err := jellyfinFileScope(s)
	if err != nil {
		return err
	}
	rows, err := scanAll(s, `SELECT f.*,l.label,l.edition FROM files f LEFT JOIN media_version_labels l ON l.file_id=f.id
		WHERE f.title_id=? AND f.present=1 AND f.episode_id IS ? AND `+fileScope+" ORDER BY f.rowid",
		append([]any{title, episode}, args...)...)
	if err != nil {
		return err
	}
	resolver := media.NewResolver(c.mediaOptions, s)
	resolver.Prepare([]string{title})
	sources := []any{}
	for _, row := range rows {
		fileID, path := rowText(row, "id"), rowText(row, "path")
		whole, err := resolver.WholeFileAllowed(fileID, path)
		if err != nil {
			return err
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
			return err
		}
		id, err := c.aliases.id(s, "media-source", fileID)
		if err != nil {
			return err
		}
		if len(sources) == 0 {
			id, _ = item["Id"].(string)
		}
		source := jellyfinSource(id, row, actual, len(sources)+1)
		sources = append(sources, source)
	}
	item["MediaSources"] = sources
	return nil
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
