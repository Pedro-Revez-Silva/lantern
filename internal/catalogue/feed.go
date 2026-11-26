package catalogue

import (
	"errors"
	"slices"

	"lantern/internal/api"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/media"
)

const (
	watchLaterBoost = 8
	likedBoost      = 4
	watchLaterRail  = 12
)

var errGenres = errors.New("catalogue: a title's genres are not a list")

type Recommendation struct {
	*Title
	Reason string  `json:"reason"`
	Score  float64 `json:"score"`
}

type Feed struct {
	Featured    *Title           `json:"featured"`
	Continuing  []*Title         `json:"continuing"`
	NextUp      []*Title         `json:"nextUp"`
	Ready       []*Title         `json:"ready"`
	Recommended []Recommendation `json:"recommended"`
	WatchLater  []*Title         `json:"watchLater"`
	Family      []*Title         `json:"family"`
	Recent      []*Title         `json:"recent"`
}

type weights struct {
	keys   []any
	values []float64
}

func (w *weights) index(key any) int {
	return slices.IndexFunc(w.keys, func(k any) bool { return sameValueZero(k, key) })
}

func (w *weights) get(key any) float64 {
	if i := w.index(key); i >= 0 {
		return w.values[i]
	}
	return 0
}

func (w *weights) add(key any, value float64) {
	if i := w.index(key); i >= 0 {
		w.values[i] += value
		return
	}
	w.keys = append(w.keys, key)
	w.values = append(w.values, value)
}

func iterated(genres any) ([]any, error) {
	switch list := genres.(type) {
	case []any:
		return list, nil
	case string:
		var out []any
		for i := 0; i < len(list); {
			_, size := jsstring.DecodeRune(list[i:])
			out = append(out, list[i:i+size])
			i += size
		}
		return out, nil
	}
	return nil, errGenres
}

func (c *candidate) progress() (float64, error) {
	_, progress, err := c.playback()
	return progress, err
}

func (c *candidate) requestState() (any, any, error) {
	if !c.requested {
		return nil, nil, nil
	}
	t, err := c.details()
	if err != nil {
		return nil, nil, err
	}
	return t.RequestAvailability, t.RequestCompleted, nil
}

func (c *candidate) playable() (bool, error) {
	t, err := c.details()
	if err != nil {
		return false, err
	}
	return truthy(t.FileID) || t.Playable != nil, nil
}

func tasteWeight(c *candidate) float64 {
	switch {
	case c.liked:
		return 4
	case c.requested:
		return 3
	case c.inList:
		return 2
	}
	return 1
}

type activityMark struct {
	order, updated any
}

func (m *Model) keyedRows(query, key string, args ...any) (map[string]media.Row, []string, error) {
	rows, err := m.all(query, args...)
	if err != nil {
		return nil, nil, err
	}
	out, order := map[string]media.Row{}, []string{}
	for _, row := range rows {
		id := api.JSString(js(row, key))
		if _, seen := out[id]; !seen {
			order = append(order, id)
		}
		out[id] = row
	}
	return out, order, nil
}

func candidateID(c *candidate) string {
	return api.JSString(js(c.row, "id"))
}

func filterCandidates(list []*candidate, keep func(*candidate) (bool, error)) ([]*candidate, error) {
	var out []*candidate
	for _, c := range list {
		ok, err := keep(c)
		if err != nil {
			return nil, err
		}
		if ok {
			out = append(out, c)
		}
	}
	return out, nil
}

func (m *Model) titlesOf(list []*candidate) ([]*Title, error) {
	out := []*Title{}
	for _, c := range list {
		t, err := c.details()
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, nil
}

func (m *Model) Feed() (*Feed, error) {
	all, err := m.candidates(Filters{})
	if err != nil {
		return nil, err
	}
	m.prepareCandidates(all)
	activity, _, err := m.keyedRows("SELECT title_id,MAX(activity_order) activity_order,MAX(updated_at) updated_at FROM progress WHERE profile_id=? GROUP BY title_id", "title_id", m.profile.ID)
	if err != nil {
		return nil, err
	}
	mark := func(c *candidate) activityMark {
		row, ok := activity[candidateID(c)]
		if !ok {
			return activityMark{}
		}
		return activityMark{order: js(row, "activity_order"), updated: js(row, "updated_at")}
	}
	orNumber := func(value any) float64 {
		if value == nil {
			return 0
		}
		return api.Number(value)
	}
	orText := func(value any) string {
		if value == nil {
			return ""
		}
		return api.JSString(value)
	}
	recentActivity := func(a, b *candidate) int {
		ma, mb := mark(a), mark(b)
		if d := orNumber(mb.order) - orNumber(ma.order); d != 0 && d == d {
			if d < 0 {
				return -1
			}
			return 1
		}
		return compareUnits(orText(mb.updated), orText(ma.updated))
	}
	feedback, _, err := m.keyedRows("SELECT title_id,signal FROM recommendation_feedback WHERE profile_id=?", "title_id", m.profile.ID)
	if err != nil {
		return nil, err
	}
	signal := func(c *candidate) any { return js(feedback[candidateID(c)], "signal") }
	rejected := func(c *candidate) bool { s := signal(c); return s == any("dislike") || s == any("hide") }
	interests, err := filterCandidates(all, func(c *candidate) (bool, error) {
		if c.requested || c.inList || c.liked {
			return true, nil
		}
		done, err := c.completed()
		if err != nil || done {
			return done, err
		}
		progress, err := c.progress()
		return progress > 0, err
	})
	if err != nil {
		return nil, err
	}
	w := &weights{}
	for _, c := range interests {
		if rejected(c) {
			continue
		}
		genres, err := iterated(c.genres)
		if err != nil {
			return nil, err
		}
		for _, genre := range genres {
			w.add(genre, tasteWeight(c))
		}
	}
	for _, c := range all {
		if signal(c) == any("dislike") {
			genres, err := iterated(c.genres)
			if err != nil {
				return nil, err
			}
			for _, genre := range genres {
				w.add(genre, -2)
			}
		}
	}
	type scored struct {
		c         *candidate
		available bool
		reason    string
		score     float64
	}
	var picks []scored
	for _, c := range all {
		if done, err := c.completed(); err != nil {
			return nil, err
		} else if done {
			continue
		}
		if progress, err := c.progress(); err != nil {
			return nil, err
		} else if progress != 0 {
			continue
		}
		available, err := c.isAvailable()
		if err != nil {
			return nil, err
		}
		if (available && c.requested) || rejected(c) {
			continue
		}
		genres, ok := c.genres.([]any)
		if !ok {
			return nil, errGenres
		}
		sorted := slices.Clone(genres)
		slices.SortStableFunc(sorted, func(a, b any) int {
			d := w.get(b) - w.get(a)
			switch {
			case d < 0:
				return -1
			case d > 0:
				return 1
			}
			return 0
		})
		var genre any
		if len(sorted) > 0 {
			genre = sorted[0]
		}
		var reference *candidate
		for _, other := range interests {
			if candidateID(other) == candidateID(c) || !other.requested {
				continue
			}
			includes := false
			switch list := other.genres.(type) {
			case []any:
				includes = slices.ContainsFunc(list, func(g any) bool { return sameValueZero(g, genre) })
			case string:
				includes = unitsContain(list, jsString(genre))
			}
			if includes {
				reference = other
				break
			}
		}
		pick := scored{c: c, available: available}
		switch {
		case c.requested:
			pick.reason = "On your request list"
		case c.inList:
			pick.reason = "Saved to watch later"
		case c.liked:
			pick.reason = "Because you liked this title"
		case reference != nil:
			pick.reason = "Because you requested " + api.JSString(js(reference.row, "name"))
		case w.get(genre) > 0:
			text, ok := genre.(string)
			if !ok {
				return nil, errGenres
			}
			pick.reason = "More " + jsunicode.ToLower(text) + " for you"
		default:
			pick.reason = "Something to discover"
		}
		for _, g := range genres {
			pick.score += w.get(g)
		}
		if available {
			pick.score += 3
		}
		if c.inList {
			pick.score += watchLaterBoost
		}
		if c.liked {
			pick.score += likedBoost
		}
		picks = append(picks, pick)
	}
	slices.SortStableFunc(picks, func(a, b scored) int {
		d := flagNumber(b.available) - flagNumber(a.available)
		if d == 0 || d != d {
			d = b.score - a.score
		}
		switch {
		case d < 0:
			return -1
		case d > 0:
			return 1
		}
		return 0
	})
	feed := &Feed{Recommended: []Recommendation{}}
	for _, pick := range picks[:min(10, len(picks))] {
		t, err := pick.c.details()
		if err != nil {
			return nil, err
		}
		feed.Recommended = append(feed.Recommended, Recommendation{Title: t, Reason: pick.reason, Score: pick.score})
	}
	continuing, err := filterCandidates(all, func(c *candidate) (bool, error) {
		action, _, err := c.playback()
		if err != nil || action != "resume" {
			return false, err
		}
		return c.playable()
	})
	if err != nil {
		return nil, err
	}
	slices.SortStableFunc(continuing, recentActivity)
	ready, err := filterCandidates(all, func(c *candidate) (bool, error) {
		availability, completed, err := c.requestState()
		return availability == any("ready") && !truthy(completed), err
	})
	if err != nil {
		return nil, err
	}
	nextUp, err := filterCandidates(all, func(c *candidate) (bool, error) {
		if js(c.row, "kind") != any("series") {
			return false, nil
		}
		action, _, err := c.playback()
		if err != nil || action != "next" {
			return false, err
		}
		available, err := c.isAvailable()
		if err != nil || !available {
			return false, err
		}
		return c.playable()
	})
	if err != nil {
		return nil, err
	}
	slices.SortStableFunc(nextUp, recentActivity)
	var featured *candidate
	switch {
	case len(continuing) > 0:
		featured = continuing[0]
	case len(nextUp) > 0:
		featured = nextUp[0]
	case len(ready) > 0:
		featured = ready[0]
	default:
		for _, c := range all {
			available, err := c.isAvailable()
			if err != nil {
				return nil, err
			}
			if available {
				featured = c
				break
			}
		}
		if featured == nil && len(all) > 0 {
			featured = all[0]
		}
	}
	savedRows, err := m.all("SELECT title_id FROM watchlist WHERE profile_id=? ORDER BY rowid DESC", m.profile.ID)
	if err != nil {
		return nil, err
	}
	saved := map[string]int{}
	for i, row := range savedRows {
		saved[api.JSString(js(row, "title_id"))] = i
	}
	watchLater, err := filterCandidates(all, func(c *candidate) (bool, error) {
		if _, ok := saved[candidateID(c)]; !ok {
			return false, nil
		}
		done, err := c.completed()
		return !done, err
	})
	if err != nil {
		return nil, err
	}
	slices.SortStableFunc(watchLater, func(a, b *candidate) int { return saved[candidateID(a)] - saved[candidateID(b)] })
	family, err := filterCandidates(all, func(c *candidate) (bool, error) {
		rating := js(c.row, "age_rating")
		return rating != nil && api.Number(rating) < 12, nil
	})
	if err != nil {
		return nil, err
	}
	recent, err := filterCandidates(all, func(c *candidate) (bool, error) { return c.isAvailable() })
	if err != nil {
		return nil, err
	}
	if featured != nil {
		if feed.Featured, err = featured.details(); err != nil {
			return nil, err
		}
	}
	for _, rail := range []struct {
		into *[]*Title
		list []*candidate
	}{
		{&feed.Continuing, continuing},
		{&feed.NextUp, nextUp},
		{&feed.Ready, ready},
		{&feed.WatchLater, watchLater[:min(watchLaterRail, len(watchLater))]},
		{&feed.Family, family[:min(8, len(family))]},
		{&feed.Recent, recent[:min(10, len(recent))]},
	} {
		if *rail.into, err = m.titlesOf(rail.list); err != nil {
			return nil, err
		}
	}
	return feed, nil
}

func flagNumber(v bool) float64 {
	if v {
		return 1
	}
	return 0
}
