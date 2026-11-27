package routes

import (
	"math"
	"regexp"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
)

var jellyfinResumePath = regexp.MustCompile(`^(useritems|users/[^/]+/items)/resume$`)

func (h jellyfinRoutes) resume(c *jellyfinCall, s *api.Scope) (jellyfinResponse, error) {
	q := c.query
	if q.onlyOtherMediaTypes() {
		index, err := q.number("startIndex", 0)
		return jellyfinJSON(jellyfinPage(nil, 0, index)), err
	}
	page, err := q.page()
	if err != nil {
		return jellyfinResponse{}, err
	}
	page.limit = min(page.limit, 200)
	if page.start != math.Trunc(page.start) {
		return jellyfinResponse{}, api.Fail(500, api.MessageInternal)
	}
	titleScope, titleArgs, err := s.TitleScopeSQL("t")
	if err != nil {
		return jellyfinResponse{}, err
	}
	fileScope, fileArgs, err := jellyfinFileScope(s)
	if err != nil {
		return jellyfinResponse{}, err
	}
	filter := ` FROM progress p JOIN titles t ON t.id=p.title_id
		WHERE p.profile_id=? AND p.completed=0 AND p.position>0 AND ` + ageClause + " AND " + titleScope +
		" AND EXISTS (SELECT 1 FROM files f WHERE f.title_id=t.id AND f.present=1 AND " + fileScope +
		" AND ((t.kind='movie' AND f.episode_id IS NULL) OR f.episode_id=p.item_id))"
	args := append([]any{s.Profile.ID, s.Profile.AgeLimit, s.Profile.AgeLimit}, titleArgs...)
	args = append(args, fileArgs...)
	var total int64
	if err := s.QueryRow("SELECT COUNT(*)"+filter, args...).Scan(&total); err != nil {
		return jellyfinResponse{}, err
	}
	rows, err := scanAll(s, "SELECT p.item_id,p.activity_order,p.updated_at,t.id title_id,t.kind"+filter+
		" ORDER BY p.activity_order DESC,p.updated_at DESC,p.rowid LIMIT ? OFFSET ?", append(args, page.limit, page.start)...)
	if err != nil {
		return jellyfinResponse{}, err
	}
	items := []any{}
	for i, row := range rows {
		if i > 0 && row["activity_order"].JS() == rows[i-1]["activity_order"].JS() && row["updated_at"].JS() == rows[i-1]["updated_at"].JS() {
			return jellyfinResponse{}, api.ErrUnproven
		}
		ref := jellyfinRef{kind: "movie", native: rowText(row, "title_id")}
		if rowText(row, "kind") != "movie" {
			ref = jellyfinRef{kind: "episode", native: rowText(row, "item_id")}
			_, title, err := h.series(c, s, rowText(row, "title_id"))
			if err != nil {
				return jellyfinResponse{}, err
			}
			available := false
			for _, episode := range title.Episodes {
				if episode.ID == ref.native && episode.Playable != nil {
					available = true
					break
				}
			}
			if !available {
				continue
			}
		}
		item, err := h.itemFor(c, s, ref)
		if err != nil {
			return jellyfinResponse{}, err
		}
		items = append(items, item)
	}
	return jellyfinJSON(jellyfinPage(items, total, page.start)), nil
}

func (h jellyfinRoutes) nextUp(c *jellyfinCall, s *api.Scope) (jellyfinResponse, error) {
	var series any
	if seriesID := c.query.text("seriesId"); seriesID != "" {
		ref, err := c.requireRef(s, seriesID, "series")
		if err != nil {
			return jellyfinResponse{}, err
		}
		series = ref.native
	}
	titleScope, titleArgs, err := s.TitleScopeSQL("t")
	if err != nil {
		return jellyfinResponse{}, err
	}
	fileScope, fileArgs, err := jellyfinFileScope(s)
	if err != nil {
		return jellyfinResponse{}, err
	}
	sources := "'library','download'"
	if s.DemoFlag() == 1 {
		sources += ",'demo'"
	}
	rows, err := scanAll(s, `SELECT t.id,MAX(p.activity_order) activity_order FROM titles t JOIN progress p
		ON p.title_id=t.id AND p.profile_id=? WHERE t.kind='series' AND `+ageClause+
		" AND (? IS NULL OR t.id=?) AND "+titleScope+
		" AND EXISTS (SELECT 1 FROM files f WHERE f.title_id=t.id AND f.present=1 AND f.source IN ("+sources+") AND "+fileScope+
		") GROUP BY t.id ORDER BY activity_order DESC,t.id LIMIT 100",
		append(append([]any{s.Profile.ID, s.Profile.AgeLimit, s.Profile.AgeLimit, series, series}, titleArgs...), fileArgs...)...)
	if err != nil {
		return jellyfinResponse{}, err
	}
	items := []any{}
	for i, row := range rows {
		if i > 0 && row["activity_order"].JS() == rows[i-1]["activity_order"].JS() {
			return jellyfinResponse{}, api.ErrUnproven
		}
		detail, title, err := h.series(c, s, rowText(row, "id"))
		if err != nil {
			return jellyfinResponse{}, err
		}
		if !slices.Contains([]string{"start", "resume", "next"}, title.PlaybackAction) {
			continue
		}
		for _, episode := range title.Episodes {
			if !same(episode.ID, title.PlayEpisodeID) || episode.Playable == nil || episode.Completed {
				continue
			}
			if strings.EqualFold(c.query.text("enableResumable"), "false") && api.Number(episode.Position) > 0 {
				break
			}
			id := api.JSString(episode.ID)
			states, err := jellyfinProgress(s, []string{id})
			if err != nil {
				return jellyfinResponse{}, err
			}
			item, err := c.episodeItem(s, detail, title, episode, states[id])
			if err != nil {
				return jellyfinResponse{}, err
			}
			items = append(items, item)
			break
		}
	}
	page, err := c.query.page()
	return jellyfinJSON(page.page(items)), err
}

func jellyfinOrdinaryProgress(s *api.Scope, ids []string) (bool, error) {
	if len(ids) == 0 {
		return true, nil
	}
	encoded, err := jsjson.Marshal(ids)
	if err != nil {
		return false, err
	}
	checks := []struct {
		table     string
		predicate string
		args      []any
	}{
		{"media_version_progress", "profile_id=? AND item_id IN (SELECT value FROM json_each(?))", []any{s.Profile.ID, string(encoded)}},
		{"episode_segment_progress", "profile_id=? AND item_id IN (SELECT value FROM json_each(?))", []any{s.Profile.ID, string(encoded)}},
		{"episode_part_progress", "profile_id=? AND item_id IN (SELECT value FROM json_each(?))", []any{s.Profile.ID, string(encoded)}},
		{"media_default_promotions", "item_id IN (SELECT value FROM json_each(?))", []any{string(encoded)}},
		{"episode_file_segments", "episode_id IN (SELECT value FROM json_each(?))", []any{string(encoded)}},
		{"episode_part_sets", "episode_id IN (SELECT value FROM json_each(?))", []any{string(encoded)}},
	}
	for _, check := range checks {
		exists, err := jellyfinTableExists(s, check.table)
		if err != nil {
			return false, err
		}
		if !exists {
			continue
		}
		var found bool
		if err := s.QueryRow("SELECT EXISTS (SELECT 1 FROM "+check.table+" WHERE "+check.predicate+")", check.args...).Scan(&found); err != nil {
			return false, err
		}
		if found {
			return false, nil
		}
	}
	return true, nil
}
