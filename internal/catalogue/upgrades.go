package catalogue

import (
	"lantern/internal/api"
	"lantern/internal/media"
)

func versionKey(fileID any) string {
	return "file:" + api.JSString(fileID)
}

func (m *Model) promote(titleID any, files []media.Row, playables map[string][]media.Playable) ([]media.Row, error) {
	present, err := m.table("media_default_promotions")
	if err != nil || !present {
		return files, err
	}
	promotions, err := m.all("SELECT * FROM media_default_promotions WHERE title_id=? ORDER BY at DESC,rowid DESC", titleID)
	if err != nil || len(promotions) == 0 {
		return files, err
	}
	var items []any
	for _, p := range promotions {
		item := js(p, "episode_id")
		if !includes(items, item) {
			items = append(items, item)
		}
	}
	for _, episodeID := range items {
		var own []media.Row
		for _, f := range files {
			if same(js(f, "episode_id"), episodeID) {
				own = append(own, f)
			}
		}
		ordered := preferUpgraded(promotions, episodeID, own)
		itemID := episodeID
		if itemID == nil {
			itemID = titleID
		}
		chosen, err := m.effectiveUpgradedFile(titleID, itemID, ordered)
		if err != nil {
			return nil, err
		}
		if chosen == nil && len(ordered) > 0 {
			chosen = ordered[0]
		}
		if chosen == nil {
			continue
		}
		reordered := []media.Row{chosen}
		for _, f := range files {
			if !sameRow(f, chosen) {
				reordered = append(reordered, f)
			}
		}
		files = reordered
		if key, ok := episodeID.(string); ok && key != "" {
			list := playables[key]
			index := -1
			for i, p := range list {
				if p.Kind == "file" && p.FileID == text(chosen, "id") {
					index = i
					break
				}
			}
			if index > 0 {
				moved := append([]media.Playable{list[index]}, list[:index]...)
				playables[key] = append(moved, list[index+1:]...)
			}
		}
	}
	return files, nil
}

func sameRow(a, b media.Row) bool {
	return js(a, "rowid") == js(b, "rowid") && same(js(a, "id"), js(b, "id"))
}

func preferUpgraded(promotions []media.Row, episodeID any, list []media.Row) []media.Row {
	for _, p := range promotions {
		if !same(js(p, "episode_id"), episodeID) {
			continue
		}
		index := -1
		for i, f := range list {
			if same(js(f, "id"), js(p, "to_file_id")) {
				index = i
				break
			}
		}
		if index < 0 {
			continue
		}
		if index == 0 {
			return list
		}
		out := []media.Row{list[index]}
		out = append(out, list[:index]...)
		return append(out, list[index+1:]...)
	}
	return list
}

func (m *Model) effectiveUpgradedFile(titleID, itemID any, ordered []media.Row) (media.Row, error) {
	if len(ordered) == 0 {
		return nil, nil
	}
	found, err := m.exists("SELECT 1 one FROM media_default_promotions WHERE title_id=? AND item_id=? LIMIT 1", titleID, itemID)
	if err != nil || !found {
		return nil, err
	}
	ordinary, err := m.one("SELECT position,completed,activity_order FROM progress WHERE profile_id=? AND item_id=? AND title_id=?", m.profile.ID, itemID, titleID)
	if err != nil {
		return nil, err
	}
	rows, err := m.all("SELECT file_id,position,completed,progress_order FROM media_version_progress WHERE profile_id=? AND item_id=? AND title_id=?", m.profile.ID, itemID, titleID)
	if err != nil {
		return nil, err
	}
	segmentOrder := -1.0
	if present, err := m.table("episode_segment_progress"); err != nil {
		return nil, err
	} else if present {
		row, err := m.one("SELECT MAX(progress_order) n FROM episode_segment_progress WHERE profile_id=? AND item_id=? AND title_id=?", m.profile.ID, itemID, titleID)
		if err != nil {
			return nil, err
		}
		if !row["n"].IsNull() {
			segmentOrder = api.Number(js(row, "n"))
		}
	}
	sortByProgress(rows)
	latestOrder := -1.0
	if len(rows) > 0 && !rows[0]["progress_order"].IsNull() {
		latestOrder = api.Number(js(rows[0], "progress_order"))
	}
	newest := latestOrder
	if segmentOrder > newest {
		newest = segmentOrder
	}
	legacy := ordinary != nil && api.Number(js(ordinary, "activity_order")) > newest
	if !legacy && segmentOrder > latestOrder {
		return ordered[0], nil
	}
	legacyKey, released, err := m.upgradeResume(titleID, itemID, ordinary, rows, legacy)
	if err != nil {
		return nil, err
	}
	key := ""
	if legacy {
		key = legacyKey
	} else if len(rows) > 0 {
		key = versionKey(js(rows[0], "file_id"))
	}
	if key == "" || released[key] {
		return ordered[0], nil
	}
	for _, f := range ordered {
		if versionKey(js(f, "id")) == key {
			return f, nil
		}
	}
	return ordered[0], nil
}

func sortByProgress(rows []media.Row) {
	for i := 1; i < len(rows); i++ {
		for j := i; j > 0; j-- {
			difference := api.Number(js(rows[j-1], "progress_order")) - api.Number(js(rows[j], "progress_order"))
			if !(difference < 0) {
				break
			}
			rows[j], rows[j-1] = rows[j-1], rows[j]
		}
	}
}

func (m *Model) upgradeResume(titleID, itemID any, ordinary media.Row, rows []media.Row, legacy bool) (string, map[string]bool, error) {
	released := map[string]bool{}
	promotions, err := m.all("SELECT * FROM media_default_promotions WHERE title_id=? AND item_id=? ORDER BY at,rowid", titleID, itemID)
	if err != nil || len(promotions) == 0 {
		return "", released, err
	}
	legacyKey := ""
	if legacy && ordinary != nil {
		association, err := m.one(`SELECT a.file_id FROM media_default_resume_associations a JOIN media_default_promotions p ON p.id=a.promotion_id
       WHERE a.profile_id=? AND a.item_id=? AND a.title_id=? AND a.activity_order=? ORDER BY p.at,p.rowid LIMIT 1`, m.profile.ID, itemID, titleID, api.Number(js(ordinary, "activity_order")))
		if err != nil {
			return "", nil, err
		}
		if association != nil {
			legacyKey = versionKey(js(association, "file_id"))
			if truthy(js(ordinary, "completed")) || !(api.Number(js(ordinary, "position")) > 0) {
				released[legacyKey] = true
			}
		}
	}
	for _, p := range promotions {
		from := js(p, "from_version_key")
		if !truthy(from) {
			continue
		}
		for _, r := range rows {
			if versionKey(js(r, "file_id")) == from {
				if api.Number(js(r, "progress_order")) <= api.Number(js(p, "boundary_order")) && (truthy(js(r, "completed")) || !(api.Number(js(r, "position")) > 0)) {
					released[api.JSString(from)] = true
				}
				break
			}
		}
	}
	return legacyKey, released, nil
}
