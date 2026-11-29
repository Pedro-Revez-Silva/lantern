package catalogue

import (
	"slices"

	"lantern/internal/api"
)

func isPlayable(e Episode) bool {
	return truthy(e.FileID) || e.Playable != nil
}

func includes(scope []any, value any) bool {
	for _, item := range scope {
		if same(item, value) {
			return true
		}
	}
	return false
}

type following struct {
	episode int
	season  any
	blocked bool
}

func followingEpisode(episodes []Episode, seasons []Season, current Episode) following {
	for i, e := range episodes {
		if same(e.Season, current.Season) && api.Number(e.Number) > api.Number(current.Number) {
			if api.Number(e.Number) == api.Number(current.Number)+1 {
				return following{episode: i, season: current.Season}
			}
			return following{episode: -1, season: current.Season, blocked: true}
		}
	}
	for _, s := range seasons {
		if same(s.Number, current.Season) {
			count := 0.0
			for _, e := range episodes {
				if same(e.Season, current.Season) {
					count++
				}
			}
			if !s.Loaded || count < s.EpisodeCount {
				return following{episode: -1, season: current.Season, blocked: true}
			}
			break
		}
	}
	for _, s := range seasons {
		if s.Number > api.Number(current.Season) {
			next := -1
			for i, e := range episodes {
				if same(e.Season, s.Number) {
					next = i
					break
				}
			}
			if s.Number == api.Number(current.Season)+1 && next >= 0 && api.Number(episodes[next].Number) == 1 {
				return following{episode: next, season: s.Number}
			}
			return following{episode: -1, season: s.Number, blocked: true}
		}
	}
	return following{episode: -1}
}

type selected struct {
	episode int
	season  any
	action  string
}

func selectEpisode(episodes []Episode, seasons []Season, activity []any, scope []any, scoped bool) selected {
	inScope := func(season any) bool { return !scoped || includes(scope, season) }
	var relevant []int
	for i, e := range episodes {
		if inScope(e.Season) {
			relevant = append(relevant, i)
		}
	}
	pick := func(index int, action string) selected {
		if !isPlayable(episodes[index]) {
			action = "choose"
		}
		return selected{episode: index, season: episodes[index].Season, action: action}
	}
	latest := -1
	for _, item := range activity {
		for _, i := range relevant {
			if same(episodes[i].ID, item) {
				latest = i
				break
			}
		}
		if latest >= 0 {
			break
		}
	}
	if latest >= 0 && !episodes[latest].Completed {
		if api.Number(episodes[latest].Position) > 0 {
			return pick(latest, "resume")
		}
		return pick(latest, "start")
	}
	if latest >= 0 {
		cursor := latest
		for {
			next := followingEpisode(episodes, seasons, episodes[cursor])
			if next.blocked {
				return selected{episode: -1, season: next.season, action: "choose"}
			}
			if next.episode < 0 || (scoped && !includes(scope, episodes[next.episode].Season)) {
				break
			}
			if !episodes[next.episode].Completed {
				return pick(next.episode, "next")
			}
			cursor = next.episode
		}
		replay := -1
		for _, i := range relevant {
			if isPlayable(episodes[i]) && same(episodes[i].Season, episodes[latest].Season) {
				replay = i
				break
			}
		}
		if replay < 0 {
			for _, i := range relevant {
				if isPlayable(episodes[i]) {
					replay = i
					break
				}
			}
		}
		if replay < 0 {
			replay = latest
		}
		return pick(replay, "replay")
	}
	first := -1
	for _, i := range relevant {
		if !episodes[i].Completed {
			first = i
			break
		}
	}
	if first < 0 {
		for _, i := range relevant {
			if isPlayable(episodes[i]) {
				first = i
				break
			}
		}
	}
	if first < 0 {
		var season any
		for _, s := range seasons {
			if inScope(s.Number) {
				season = s.Number
				break
			}
		}
		return selected{episode: -1, season: season, action: "choose"}
	}
	var earlier *Season
	for i, s := range seasons {
		if inScope(s.Number) && s.Number < api.Number(episodes[first].Season) && (!s.Loaded || s.EpisodeCount > 0) {
			earlier = &seasons[i]
			break
		}
	}
	if earlier != nil || api.Number(episodes[first].Number) != 1 {
		var season any = episodes[first].Season
		if earlier != nil {
			season = earlier.Number
		}
		return selected{episode: -1, season: season, action: "choose"}
	}
	if episodes[first].Completed {
		return pick(first, "replay")
	}
	return pick(first, "start")
}

func completeScope(episodes []Episode, seasons []Season, scope []any, scoped bool) bool {
	inScope := func(season any) bool { return !scoped || includes(scope, season) }
	var summaries []Season
	for _, s := range seasons {
		if inScope(s.Number) {
			summaries = append(summaries, s)
		}
	}
	var relevant []Episode
	for _, e := range episodes {
		if inScope(e.Season) {
			relevant = append(relevant, e)
		}
	}
	if len(relevant) == 0 || len(summaries) == 0 {
		return false
	}
	if scoped {
		for _, n := range scope {
			if !slices.ContainsFunc(summaries, func(s Season) bool { return same(s.Number, n) }) {
				return false
			}
		}
	}
	for _, s := range summaries {
		count := 0.0
		for _, e := range episodes {
			if same(e.Season, s.Number) {
				count++
			}
		}
		if !s.Loaded || count < s.EpisodeCount {
			return false
		}
	}
	for _, e := range relevant {
		if !e.Completed {
			return false
		}
	}
	return true
}

func (t *Title) ScopeAvailability(scope []any) string {
	return scopeAvailability(api.JSString(t.Kind), t.Episodes, t.Available, scope, scope != nil, t.Seasons)
}

func scopeAvailability(kind string, episodes []Episode, available bool, scope []any, scoped bool, summaries []Season) string {
	if kind == "movie" {
		if available {
			return "ready"
		}
		return "unavailable"
	}
	inScope := func(season any) bool { return !scoped || includes(scope, season) }
	var relevant []Episode
	for _, e := range episodes {
		if inScope(e.Season) {
			relevant = append(relevant, e)
		}
	}
	expected := 0.0
	var known []Season
	for _, s := range summaries {
		if inScope(s.Number) {
			expected += s.EpisodeCount
			known = append(known, s)
		}
	}
	ready := len(relevant) > 0
	for _, s := range known {
		ready = ready && s.Loaded
	}
	if scoped {
		for _, n := range scope {
			ready = ready && slices.ContainsFunc(known, func(s Season) bool { return same(s.Number, n) })
		}
	}
	ready = ready && float64(len(relevant)) >= expected
	for _, e := range relevant {
		ready = ready && isPlayable(e)
	}
	if ready {
		return "ready"
	}
	for _, e := range relevant {
		if isPlayable(e) {
			return "partial"
		}
	}
	return "unavailable"
}
