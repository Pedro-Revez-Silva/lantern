package routes

import (
	"math"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/media"
)

type libraryRetentionItem struct {
	TitleID   string `json:"titleId"`
	ItemID    string `json:"itemId"`
	EpisodeID any    `json:"episodeId"`
	FileID    string `json:"fileId"`
	SegmentID any    `json:"segmentId"`
}

func libraryRetentionItems(q recordingQueries, files []consolidationRow) ([]libraryRetentionItem, string, error) {
	items := []libraryRetentionItem{}
	for _, entry := range files {
		f := entry.data
		id := scanText(f, "id")
		set, err := retentionOptionalRow(q, "combined_episode_sets", "SELECT id,path FROM combined_episode_sets WHERE file_id=?", id)
		if err != nil {
			return nil, "", err
		}
		if set != nil {
			if scanText(set, "path") != scanText(f, "path") {
				return items, "range-unsupported", nil
			}
			segments, err := retentionOptionalRows(q, "episode_file_segments", "SELECT id,title_id,episode_id FROM episode_file_segments WHERE set_id=? ORDER BY ordinal", set["id"].JS())
			if err != nil {
				return nil, "", err
			}
			if len(segments) == 0 {
				return items, "range-unsupported", nil
			}
			for _, segment := range segments {
				items = append(items, libraryRetentionItem{scanText(segment, "title_id"), scanText(segment, "episode_id"), segment["episode_id"].JS(), id, segment["id"].JS()})
			}
			continue
		}
		title, err := firstRow(q, "SELECT kind FROM titles WHERE id=?", f["title_id"].JS())
		if err != nil {
			return nil, "", err
		}
		if title == nil {
			return items, "not-available", nil
		}
		titleID, episode := scanText(f, "title_id"), f["episode_id"].JS()
		item := titleID
		if episode != nil {
			item = scanText(f, "episode_id")
		} else if scanText(title, "kind") == "series" {
			return items, "history-ambiguous", nil
		}
		items = append(items, libraryRetentionItem{titleID, item, episode, id, nil})
	}
	return items, "", nil
}

func libraryRetentionTime(value any) (float64, bool) {
	if time, ok := value.(float64); ok {
		return time, !math.IsNaN(time) && !math.IsInf(time, 0)
	}
	text := api.JSString(value)
	if quarantineSDLDate.MatchString(text) {
		text = strings.Replace(text, " ", "T", 1) + "Z"
	}
	return jsdate.Parse(text)
}

func libraryRetentionPositive(row media.Row, at int64) (float64, string) {
	if row["completed"].JS() != float64(1) {
		return 0, "not-completed"
	}
	position, positionKnown := row["position"].JS().(float64)
	duration, durationKnown := row["duration"].JS().(float64)
	if !positionKnown || !durationKnown || math.IsNaN(position) || math.IsNaN(duration) ||
		math.IsInf(position, 0) || math.IsInf(duration, 0) || duration <= 0 || position < duration*0.95 || position > duration+1 {
		return 0, "not-completed"
	}
	time, ok := libraryRetentionTime(row["updated_at"].JS())
	if !ok || time <= 0 || time > float64(at) {
		return 0, "activity-unreadable"
	}
	return time, ""
}

func libraryRetentionLegacyFile(q recordingQueries, profile string, item libraryRetentionItem, ordinary media.Row, present []string) (string, error) {
	promoted, err := retentionOptionalFound(q, "media_default_promotions", "SELECT 1 FROM media_default_promotions WHERE title_id=? AND item_id=? LIMIT 1", item.TitleID, item.ItemID)
	if err != nil {
		return "", err
	}
	if promoted {
		row, err := firstRow(q, `SELECT a.file_id FROM media_default_resume_associations a JOIN media_default_promotions p ON p.id=a.promotion_id
			WHERE a.profile_id=? AND a.item_id=? AND a.title_id=? AND a.activity_order=? ORDER BY p.at,p.rowid LIMIT 1`,
			profile, item.ItemID, item.TitleID, ordinary["activity_order"].JS())
		return scanText(row, "file_id"), err
	}
	rows, err := scanRows(q, "SELECT id,present FROM files WHERE title_id=? AND episode_id IS ? ORDER BY rowid LIMIT 65", item.TitleID, item.EpisodeID)
	if err != nil || len(rows) > 64 {
		return "", err
	}
	available := slices.DeleteFunc(rows, func(row media.Row) bool {
		return row["present"].JS() != float64(1) && !slices.Contains(present, scanText(row, "id"))
	})
	if len(available) != 1 {
		return "", nil
	}
	for _, table := range []string{"episode_file_segments", "episode_part_sets"} {
		other, err := retentionOptionalFound(q, table, "SELECT 1 FROM "+table+" WHERE episode_id=? LIMIT 1", item.ItemID)
		if err != nil || other {
			return "", err
		}
	}
	return scanText(available[0], "id"), nil
}

func libraryRetentionCompletion(q recordingQueries, profile string, item libraryRetentionItem, present []string, at int64) (float64, string, []any, error) {
	args := []any{profile, item.ItemID, item.TitleID}
	ordinary, err := consolidationRows(q, "SELECT position,duration,completed,activity_order,updated_at FROM progress WHERE profile_id=? AND item_id=? AND title_id=?", args...)
	if err != nil {
		return 0, "", nil, err
	}
	versions, err := retentionOptionalObjects(q, "media_version_progress", "SELECT file_id,position,duration,completed,progress_order,updated_at FROM media_version_progress WHERE profile_id=? AND item_id=? AND title_id=?", args...)
	if err != nil {
		return 0, "", nil, err
	}
	segments, err := retentionOptionalObjects(q, "episode_segment_progress", "SELECT segment_id,position,duration,completed,progress_order,updated_at FROM episode_segment_progress WHERE profile_id=? AND item_id=? AND title_id=?", args...)
	if err != nil {
		return 0, "", nil, err
	}
	parts, err := retentionOptionalObjects(q, "episode_part_progress", "SELECT set_id,position,duration,completed,progress_order,updated_at FROM episode_part_progress WHERE profile_id=? AND item_id=? AND title_id=?", args...)
	if err != nil {
		return 0, "", nil, err
	}
	for _, row := range versions {
		row.object.Set("key", "file:"+scanText(row.data, "file_id"))
	}
	var ordinaryRow any
	if len(ordinary) > 0 {
		ordinaryRow = ordinary[0].object
	}
	evidence := []any{profile, item.ItemID, ordinaryRow, consolidationObjects(versions), consolidationObjects(segments), consolidationObjects(parts)}
	newest := math.Inf(-1)
	for _, rows := range [][]consolidationRow{versions, segments, parts} {
		for _, row := range rows {
			newest = max(newest, api.Number(row.data["progress_order"].JS()))
		}
	}
	if len(versions)+len(segments)+len(parts) == 0 {
		newest = -1
	}
	var own media.Row
	switch {
	case len(ordinary) > 0 && api.Number(ordinary[0].data["activity_order"].JS()) > newest:
		if item.SegmentID != nil {
			return 0, "not-completed", evidence, nil
		}
		own = ordinary[0].data
		if !(api.Number(own["activity_order"].JS()) > 0) {
			return 0, "history-ambiguous", evidence, nil
		}
		target, err := libraryRetentionLegacyFile(q, profile, item, own, present)
		if err != nil {
			return 0, "", nil, err
		}
		if target == "" {
			return 0, "history-ambiguous", evidence, nil
		}
		if target != item.FileID {
			return 0, "not-completed", evidence, nil
		}
	case item.SegmentID != nil:
		for _, row := range segments {
			if row.data["segment_id"].JS() == item.SegmentID {
				own = row.data
				break
			}
		}
	default:
		for _, row := range versions {
			if scanText(row.data, "file_id") == item.FileID {
				own = row.data
				break
			}
		}
	}
	time, reason := libraryRetentionPositive(own, at)
	return time, reason, evidence, nil
}
