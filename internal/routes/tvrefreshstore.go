package routes

import (
	"fmt"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/tvsource"
)

type tvLoadedChannel struct {
	tvsource.Channel
	id string
}

func (g *tvRefresh) publish(w *api.Writing, channels []tvLoadedChannel, guide *tvsource.Guide, generation string) error {
	if guide != nil {
		if err := g.saveGuide(w, guide); err != nil {
			return err
		}
	}
	if _, err := w.Exec("UPDATE tv_channels SET present=0 WHERE sample=0"); err != nil {
		return err
	}
	for _, c := range channels {
		if _, err := w.Exec(`INSERT INTO tv_channels (id,guide_id,name,number,channel_group,source_key) VALUES (?,?,?,?,?,?)
			ON CONFLICT(id) DO UPDATE SET guide_id=excluded.guide_id,name=excluded.name,number=excluded.number,channel_group=excluded.channel_group,present=1`,
			c.id, jsstring.WellFormed(c.GuideID), jsstring.WellFormed(c.Name), c.Number, jsstring.WellFormed(c.Group), g.keys.playlistKey); err != nil {
			return err
		}
	}
	if err := g.rebuildGuide(w); err != nil {
		return err
	}
	updatedAt, err := jsdate.ISOString(float64(w.Now()))
	if err != nil {
		return err
	}
	if err := tvSetting(w, "tv_updated_at", updatedAt); err != nil {
		return err
	}
	return tvSetting(w, "tv_native_refresh_generation", generation)
}

func tvSetting(w *api.Writing, key, value string) error {
	_, err := w.Exec("INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key, value)
	return err
}

func (g *tvRefresh) saveGuide(w *api.Writing, guide *tvsource.Guide) error {
	for _, table := range []string{"tv_guide_programmes", "tv_guide_channels", "tv_guide_ratings"} {
		if _, err := w.Exec("DELETE FROM " + table); err != nil {
			return err
		}
	}
	for _, c := range guide.Channels {
		if _, err := w.Exec("INSERT INTO tv_guide_channels VALUES (?,?)", jsstring.WellFormed(c.ID), jsstring.WellFormed(c.Name)); err != nil {
			return err
		}
	}
	labels := make(map[tvsource.Rating]int)
	var labelOrder []tvsource.Rating
	for _, p := range guide.Programmes {
		seen := make(map[tvsource.Rating]bool)
		for _, r := range p.Ratings {
			if !seen[r] {
				if labels[r] == 0 {
					labelOrder = append(labelOrder, r)
				}
				labels[r]++
				seen[r] = true
			}
		}
		if len(labels) > 5000 {
			return fmt.Errorf("guide exceeds the rating label limit")
		}
		id := digestText(jsstring.WellFormed(p.GuideID + ":" + p.Start + ":" + p.Title))[:32]
		ratings, err := jsjson.Marshal(p.Ratings)
		if err != nil {
			return err
		}
		if _, err := w.Exec("INSERT INTO tv_guide_programmes VALUES (?,?,?,?,?,?,?,?)",
			id, jsstring.WellFormed(p.GuideID), jsstring.WellFormed(p.Title), jsstring.WellFormed(p.Description),
			p.Start, p.End, jsstring.WellFormed(p.Category), string(ratings)); err != nil {
			return err
		}
		if p.DeclaredEnd != nil {
			if _, err := w.Exec("INSERT INTO tv_guide_declared_ends VALUES (?,?)", id, *p.DeclaredEnd); err != nil {
				return err
			}
		}
		if p.Evidence != nil {
			evidence, err := jsjson.Marshal(p.Evidence)
			if err != nil {
				return err
			}
			if _, err = w.Exec("INSERT INTO tv_guide_episode_evidence VALUES (?,?,?)", id, p.Evidence.Newness, string(evidence)); err != nil {
				return err
			}
		}
	}
	for _, r := range labelOrder {
		if _, err := w.Exec("INSERT INTO tv_guide_ratings VALUES (?,?,?)", jsstring.WellFormed(r.System), jsstring.WellFormed(r.Value), labels[r]); err != nil {
			return err
		}
	}
	return tvSetting(w, "tv_guide_source", g.keys.guideKey)
}

func (g *tvRefresh) rebuildGuide(w *api.Writing) error {
	rows, err := scanRows(w, "SELECT * FROM tv_channels WHERE present=1 AND sample=0 ORDER BY rowid")
	if err != nil {
		return err
	}
	type projection struct {
		id, namespace string
		guideID       any
	}
	var plans []projection
	var total int64
	for _, row := range rows {
		id, ok := row["id"].Text()
		if !ok {
			return api.ErrUnproven
		}
		binding := g.selection.binding(id)
		state, err := g.keys.tvGuideState(w, row, binding)
		if err != nil {
			return err
		}
		if state.status != "matched" {
			continue
		}
		var count int64
		if err := w.QueryRow("SELECT COUNT(*) FROM tv_guide_programmes WHERE guide_id=?", state.id).Scan(&count); err != nil {
			return err
		}
		total += count
		if total > 250000 {
			return fmt.Errorf("guide exceeds the projected programme limit")
		}
		namespace := digestText("guide-episode-evidence:" + g.keys.guideKey + ":" + api.JSString(state.id) + binding)[:32]
		plans = append(plans, projection{id, namespace, state.id})
	}
	if _, err := w.Exec("DELETE FROM tv_programmes WHERE channel_id IN (SELECT id FROM tv_channels WHERE sample=0)"); err != nil {
		return err
	}
	for _, p := range plans {
		if _, err := w.Exec(`INSERT INTO tv_programmes (id,channel_id,title,description,starts_at,ends_at,category)
			SELECT ?||'-'||id,?,title,description,starts_at,ends_at,category FROM tv_guide_programmes WHERE guide_id=?`, p.id, p.id, p.guideID); err != nil {
			return err
		}
		if _, err := w.Exec(`INSERT INTO tv_programme_declared_ends (programme_id,declared_end)
			SELECT ?||'-'||g.id,d.declared_end FROM tv_guide_programmes g
			JOIN tv_guide_declared_ends d ON d.programme_id=g.id AND d.declared_end=g.ends_at WHERE g.guide_id=?`, p.id, p.guideID); err != nil {
			return err
		}
		if _, err := w.Exec(`INSERT INTO tv_programme_ratings (programme_id,ratings)
			SELECT ?||'-'||id,ratings FROM tv_guide_programmes WHERE guide_id=?`, p.id, p.guideID); err != nil {
			return err
		}
		if _, err := w.Exec(`INSERT INTO tv_programme_episode_evidence (programme_id,namespace,newness,evidence)
			SELECT ?||'-'||e.programme_id,?,e.newness,e.evidence FROM tv_guide_episode_evidence e
			JOIN tv_guide_programmes g ON g.id=e.programme_id WHERE g.guide_id=?`, p.id, p.namespace, p.guideID); err != nil {
			return err
		}
	}
	return g.refreshClassifications(w)
}

func (g *tvRefresh) refreshClassifications(w *api.Writing) error {
	return g.refreshClassificationsFor(w, nil)
}

func (g *tvRefresh) refreshClassificationsFor(w *api.Writing, channel *string) error {
	query := "SELECT * FROM dvr_recordings WHERE age_rating IS NOT NULL"
	var args []any
	if channel != nil {
		query += " AND channel_id=?"
		args = append(args, *channel)
	}
	recordings, err := scanRows(w, query+" ORDER BY rowid", args...)
	if err != nil {
		return err
	}
	for _, r := range recordings {
		age, err := g.keys.boundClassification(w, r, g.selection.binding)
		if err != nil {
			return err
		}
		if age != nil && api.Number(age) <= api.Number(r["age_rating"].JS()) {
			continue
		}
		if _, err = w.Exec("UPDATE dvr_recordings SET age_rating=?,updated_at=? WHERE id=?", age, w.Now(), r["id"].JS()); err != nil {
			return err
		}
		if _, err = w.Exec("INSERT INTO dvr_events VALUES (?,?,?,?,?)", newID(), r["id"].JS(), "classification",
			"A stricter channel or programme classification was applied. Captured media is retained.", w.Now()); err != nil {
			return err
		}
	}
	return nil
}
