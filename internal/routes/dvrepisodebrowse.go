package routes

import (
	"cmp"
	"encoding/base64"
	"math"
	"net/http"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/nodepath"
)

func episodeSearchText(query string) (any, error) {
	text := jsstring.Trim(query)
	if text == "" {
		return nil, nil
	}
	if n := jsstring.CodePoints(text); n < 2 || n > 100 || tvProgrammeControl.MatchString(text) {
		return nil, api.Fail(400, "Enter 2 to 100 characters to search.")
	}
	return tvProgrammeTitleKey(text), nil
}

func (d *DVRCapture) episodeBrowseHTTP(r *api.Request) (api.Response, error) {
	method := r.HTTP.Method
	limit := 30
	if method == http.MethodGet {
		limit = 120
	}
	if err := r.RateLimit("dvr-episodes:"+r.Device, limit); err != nil {
		return api.Response{}, err
	}
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	parts := strings.Split(path, "/")
	if method == http.MethodGet {
		switch {
		case path == "dvr-episodes/links":
			return d.listEpisodeLinks(r)
		case path == "dvr-episodes/links/history":
			return d.episodeLinkHistory(r)
		case path == "dvr-episodes/links/candidates":
			return d.episodeCandidates(r)
		case path == "dvr-episodes/series":
			return d.listEpisodeSeries(r)
		case len(parts) == 3 && parts[1] == "series" && parts[2] != "" && jsstring.CodePoints(parts[2]) <= 100:
			return d.episodeChoices(r, parts[2])
		}
	}
	if method == http.MethodPost {
		if path == "dvr-episodes/links/previews" {
			return d.previewEpisodeLink(r)
		}
		if len(parts) == 5 && parts[1] == "links" && parts[2] == "previews" && parts[3] != "" && parts[4] == "confirm" {
			return d.confirmEpisodeLink(r, parts[3])
		}
	}
	return api.Response{}, api.Fail(404, "Unknown native-episode endpoint.")
}

func (d *DVRCapture) listEpisodeLinks(r *api.Request) (api.Response, error) {
	query, err := episodeRouteQuery(r, "titleId")
	if err != nil {
		return api.Response{}, err
	}
	var title any
	if value, found := query["titleId"]; found {
		title = value
	}
	out := struct {
		Items []*dvrLinkSummary `json:"items"`
		More  bool              `json:"more"`
	}{Items: []*dvrLinkSummary{}}
	err = r.Read(func(s *api.Scope) error {
		if err := requireEpisodeAdministrator(s); err != nil {
			return err
		}
		rows, err := scanRows(s, `SELECT * FROM dvr_episode_links WHERE state='current' AND (? IS NULL OR title_id=?)
			ORDER BY created_at DESC,id LIMIT 101`, title, title)
		if err != nil {
			return err
		}
		out.More = len(rows) > 100
		for _, row := range rows[:min(len(rows), 100)] {
			item, err := episodeLinkSummary(s, row)
			if err != nil {
				return err
			}
			out.Items = append(out.Items, item)
		}
		return nil
	})
	return api.JSON(out), err
}

func (d *DVRCapture) episodeLinkHistory(r *api.Request) (api.Response, error) {
	if _, err := episodeRouteQuery(r); err != nil {
		return api.Response{}, err
	}
	type item struct {
		ID     any                 `json:"id"`
		At     any                 `json:"at"`
		Action any                 `json:"action"`
		Class  any                 `json:"identityClass"`
		Title  any                 `json:"guideTitle"`
		From   *nativeEpisodeFacts `json:"from"`
		To     *nativeEpisodeFacts `json:"to"`
		Actor  any                 `json:"actorName"`
	}
	out := []item{}
	err := r.Read(func(s *api.Scope) error {
		if err := requireEpisodeAdministrator(s); err != nil {
			return err
		}
		rows, err := scanRows(s, `SELECT c.*,p.name actor_name FROM dvr_episode_link_changes c LEFT JOIN profiles p ON p.id=c.actor_id
			ORDER BY c.at DESC,c.rowid DESC LIMIT 30`)
		if err != nil {
			return err
		}
		for _, row := range rows {
			from, err := nativeDVRFacts(s, row["from_episode_id"].JS())
			if err != nil {
				return err
			}
			to, err := nativeDVRFacts(s, row["to_episode_id"].JS())
			if err != nil {
				return err
			}
			out = append(out, item{row["id"].JS(), row["at"].JS(), row["action"].JS(), row["identity_class"].JS(), row["guide_title"].JS(), from, to, row["actor_name"].JS()})
		}
		return nil
	})
	return api.JSON(out), err
}

func (d *DVRCapture) listEpisodeSeries(r *api.Request) (api.Response, error) {
	query, err := episodeRouteQuery(r, "q")
	if err != nil {
		return api.Response{}, err
	}
	type series struct {
		episodeSeriesName
		Year any `json:"year"`
	}
	out := struct {
		Items []series `json:"items"`
	}{Items: []series{}}
	err = r.Read(func(s *api.Scope) error {
		if s.Profile.AccountID == api.DemoHousehold {
			return nil
		}
		needle, err := episodeSearchText(query["q"])
		if err != nil {
			return err
		}
		rows, err := scanRows(s, `SELECT id,name,year,age_rating FROM titles WHERE kind='series' AND sample=0
			AND (? IS NULL OR LOWER(name) LIKE ?) ORDER BY name,id LIMIT 500`, needle, "%"+api.JSString(needle)+"%")
		if err != nil {
			return err
		}
		for _, row := range rows {
			visible, err := s.Visible(row["id"].JS(), row["age_rating"])
			if err != nil {
				return err
			}
			if visible {
				out.Items = append(out.Items, series{episodeSeriesName{row["id"].JS(), row["name"].JS()}, row["year"].JS()})
				if len(out.Items) == 20 {
					break
				}
			}
		}
		return nil
	})
	return api.JSON(out), err
}

func eligibleEpisodeChannels(model tvGuideModel) ([]media.Row, error) {
	out := []media.Row{}
	if !model.Configured || !model.ProgrammeSource.Loaded || model.ProgrammeSource.Problem {
		return out, nil
	}
	rows, err := scanRows(model.scope, "SELECT * FROM tv_channels WHERE present=1 AND sample=0 ORDER BY number,id")
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		facts, err := model.searchChannel(row)
		if err != nil {
			return nil, err
		}
		if facts != nil {
			out = append(out, row)
		}
	}
	return out, nil
}

func (d *DVRCapture) episodeChoices(r *api.Request, id string) (api.Response, error) {
	query, err := episodeRouteQuery(r, "season")
	if err != nil {
		return api.Response{}, err
	}
	verify := func(s *api.Scope) (media.Row, error) {
		if s.Profile.AccountID == api.DemoHousehold {
			return nil, api.Fail(404, "This series is not available for this profile.")
		}
		return episodeSeries(s, id, true)
	}
	if err := r.Read(func(s *api.Scope) error { _, err := verify(s); return err }); err != nil {
		return api.Response{}, err
	}
	if err := d.refreshRuleSource(r); err != nil {
		return api.Response{}, err
	}
	type seasonOption struct {
		Number int64 `json:"number"`
		Count  int64 `json:"episodes"`
	}
	out := struct {
		Configured bool                      `json:"configured"`
		CanRecord  bool                      `json:"canRecord"`
		Reason     any                       `json:"reason"`
		Series     episodeSeriesName         `json:"series"`
		Channels   []episodeDraftChannelView `json:"channels"`
		Seasons    []seasonOption            `json:"seasons"`
		Season     *int64                    `json:"season"`
		Episodes   []nativeEpisodeFacts      `json:"episodes"`
		Linked     int                       `json:"linkedEpisodes"`
	}{Channels: []episodeDraftChannelView{}, Seasons: []seasonOption{}, Episodes: []nativeEpisodeFacts{}}
	err = r.Read(func(s *api.Scope) error {
		series, err := verify(s)
		if err != nil {
			return err
		}
		out.Configured, out.CanRecord = d.live.env.recordsConfig, s.Profile.CanRecord
		out.Series = episodeSeriesName{series["id"].JS(), series["name"].JS()}
		model, err := d.nativeProgrammeSearchModel(s)
		if err != nil {
			return err
		}
		channels, err := eligibleEpisodeChannels(model)
		if err != nil {
			return err
		}
		switch {
		case !out.Configured:
			out.Reason = media.MessageArchiveUnconfigured
		case !out.CanRecord:
			out.Reason = "Recording is disabled for this profile or household."
		case len(channels) == 0:
			out.Reason = "No channel available to this profile has a current programme guide."
		}
		for _, row := range channels[:min(len(channels), 200)] {
			out.Channels = append(out.Channels, episodeDraftChannelView{tunerRowText(row, "id"), tunerRowText(row, "name"), tunerRowInt(row, "number")})
		}
		seasons, err := scanRows(s, "SELECT season number,COUNT(*) episodes FROM episodes WHERE title_id=? GROUP BY season ORDER BY season", id)
		if err != nil {
			return err
		}
		for _, row := range seasons {
			out.Seasons = append(out.Seasons, seasonOption{tunerRowInt(row, "number"), tunerRowInt(row, "episodes")})
		}
		if requested, supplied := query["season"]; supplied {
			n := api.Number(requested)
			if math.IsNaN(n) || n != math.Trunc(n) || n < 0 || n > 99999 {
				return api.Fail(400, "Choose a season number.")
			}
			number := int64(n)
			out.Season = &number
		} else if len(out.Seasons) > 0 {
			out.Season = &out.Seasons[0].Number
			for _, season := range out.Seasons {
				if season.Number > 0 {
					out.Season = &season.Number
					break
				}
			}
		}
		if out.Season != nil {
			episodes, err := scanRows(s, "SELECT * FROM episodes WHERE title_id=? AND season=? ORDER BY number,id LIMIT 200", id, *out.Season)
			if err != nil {
				return err
			}
			for _, e := range episodes {
				out.Episodes = append(out.Episodes, nativeEpisodeFacts{Title: id, Series: out.Series.Name,
					nativeEpisodeView: nativeEpisodeView{e["id"].JS(), e["season"].JS(), e["number"].JS(), e["name"].JS()}})
			}
		}
		out.Linked, err = usableDVREpisodes(s, id, nil)
		return err
	})
	return api.JSON(out), err
}

type episodeCandidateKey struct {
	start, channel, programme string
	number, slot              int64
}

func (k episodeCandidateKey) list() []any {
	return []any{k.start, k.number, k.channel, k.programme, k.slot}
}

func compareEpisodeCandidate(a, b episodeCandidateKey) int {
	return cmp.Or(compareTunerKeys(a.start, b.start), cmp.Compare(a.number, b.number), compareTunerKeys(a.channel, b.channel),
		compareTunerKeys(a.programme, b.programme), cmp.Compare(a.slot, b.slot))
}

func episodeCandidateCursor(raw, binding string) (episodeCandidateKey, error) {
	out := episodeCandidateKey{}
	refusal := api.Fail(409, "The guide changed since this page was loaded. Load the airings again.")
	if len(raw) > 1024 || !tvProgrammeEncoded.MatchString(raw) {
		return out, refusal
	}
	if len(raw)%4 == 1 {
		raw = raw[:len(raw)-1]
	}
	data, err := base64.RawURLEncoding.DecodeString(raw)
	if err != nil {
		return out, refusal
	}
	value, err := jsjson.Parse(string(data))
	obj, ok := value.(*jsjson.Object)
	if err != nil || !ok {
		return out, refusal
	}
	b, _ := obj.Get("b")
	key, _ := obj.Get("k")
	list, ok := key.([]any)
	if b != binding || !ok || len(list) != 5 {
		return out, refusal
	}
	out.start, ok = list[0].(string)
	number, validNumber := api.Integer(-1<<53+1, 1<<53-1)(list[1])
	out.channel, _ = list[2].(string)
	out.programme, _ = list[3].(string)
	_, validChannel := list[2].(string)
	_, validProgramme := list[3].(string)
	slot, validSlot := api.Integer(-1<<53+1, 1<<53-1)(list[4])
	if !ok || !validNumber || !validChannel || !validProgramme || !validSlot {
		return out, refusal
	}
	out.number, out.slot = int64(number.(float64)), int64(slot.(float64))
	return out, nil
}

type episodeCandidate struct {
	Handle    string                `json:"handle"`
	Class     string                `json:"identityClass"`
	Broadcast episodeBroadcastFacts `json:"broadcast"`
	Airings   int                   `json:"airings"`
	Current   *dvrLinkSummary       `json:"current"`
}

type episodeCandidatesPage struct {
	State   string             `json:"state"`
	Message any                `json:"message"`
	Time    string             `json:"serverTime"`
	Items   []episodeCandidate `json:"items"`
	Next    *string            `json:"nextCursor"`
}

func (d *DVRCapture) episodeCandidates(r *api.Request) (api.Response, error) {
	query, err := episodeRouteQuery(r, "q", "cursor")
	if err != nil {
		return api.Response{}, err
	}
	needle, err := episodeSearchText(query["q"])
	if err != nil {
		return api.Response{}, err
	}
	if err := r.Read(requireEpisodeAdministrator); err != nil {
		return api.Response{}, err
	}
	if err := d.refreshRuleSource(r); err != nil {
		return api.Response{}, err
	}
	var out episodeCandidatesPage
	err = r.Read(func(s *api.Scope) error {
		if err := requireEpisodeAdministrator(s); err != nil {
			return err
		}
		model, err := d.nativeProgrammeSearchModel(s)
		if err != nil {
			return err
		}
		out, err = d.episodeCandidatesPage(model, needle, query)
		return err
	})
	return api.JSON(out), err
}

type episodeCandidateGroup struct {
	key      episodeCandidateKey
	identity string
	value    episodeCandidate
}

func (d *DVRCapture) episodeCandidatesPage(m tvGuideModel, needle any, query map[string]string) (episodeCandidatesPage, error) {
	out := episodeCandidatesPage{State: "ok", Time: m.nowText, Items: []episodeCandidate{}}
	switch {
	case !m.Configured:
		out.State, out.Message = "not-configured", "Live TV is not connected, so there are no guide airings."
		return out, nil
	case m.ProgrammeSource.Problem || !m.ProgrammeSource.Loaded:
		out.State, out.Message = "unavailable", "Live TV could not be refreshed. Try again later."
		return out, nil
	}
	channels, err := eligibleEpisodeChannels(m)
	if err != nil {
		return out, err
	}
	if len(channels) == 0 {
		out.State, out.Message = "no-guide", "No channel available to this profile has a current programme guide."
		return out, nil
	}
	list := make([]string, 0, len(channels))
	rows := make(map[string]media.Row)
	for _, channel := range channels {
		id := tunerRowText(channel, "id")
		list = append(list, id)
		rows[id] = channel
	}
	updated := m.updatedAt
	if updated == nil {
		updated = ""
	}
	raw, err := jsjson.Marshal([]any{"episode-link-candidates-v1", m.scope.Profile.ID, m.scope.Profile.AgeLimit, needle, updated, list})
	if err != nil {
		return out, err
	}
	binding := digestText(string(raw))[:32]
	var after *episodeCandidateKey
	if cursor, exists := query["cursor"]; exists {
		key, err := episodeCandidateCursor(cursor, binding)
		if err != nil {
			return out, err
		}
		after = &key
	}
	groups, err := d.episodeCandidateGroups(m, rows, list, needle)
	if err != nil {
		return out, err
	}
	groups = slices.DeleteFunc(groups, func(g episodeCandidateGroup) bool {
		return after != nil && compareEpisodeCandidate(g.key, *after) <= 0
	})
	slices.SortFunc(groups, func(a, b episodeCandidateGroup) int { return compareEpisodeCandidate(a.key, b.key) })
	for _, group := range groups[:min(len(groups), 30)] {
		link, err := currentDVREpisodeLink(m.scope, group.identity)
		if err != nil {
			return out, err
		}
		group.value.Current, err = episodeLinkSummary(m.scope, link)
		if err != nil {
			return out, err
		}
		out.Items = append(out.Items, group.value)
	}
	if len(out.Items) == 0 {
		out.Message = "No current or upcoming airing on your channels carries a supported episode identifier."
	}
	if len(groups) > len(out.Items) {
		raw, err := jsjson.Marshal(struct {
			Key     []any  `json:"k"`
			Binding string `json:"b"`
		}{groups[len(out.Items)-1].key.list(), binding})
		if err != nil {
			return out, err
		}
		cursor := base64.RawURLEncoding.EncodeToString(raw)
		out.Next = &cursor
	}
	return out, nil
}

func (d *DVRCapture) episodeCandidateGroups(m tvGuideModel, channels map[string]media.Row, list []string, needle any) ([]episodeCandidateGroup, error) {
	ids, err := jsjson.Marshal(list)
	if err != nil {
		return nil, err
	}
	until, err := jsdate.ISOString(m.now + tvProgrammeHorizon)
	if err != nil {
		return nil, err
	}
	programmes, err := scanRows(m.scope, `SELECT p.*,r.ratings,e.namespace,e.evidence episode_evidence FROM tv_programmes p
		JOIN tv_programme_episode_evidence e ON p.id=e.programme_id LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id
		WHERE p.channel_id IN (SELECT value FROM json_each(?)) AND p.ends_at>? AND p.starts_at<?
		ORDER BY p.starts_at,p.id LIMIT 5000`, string(ids), m.nowText, until)
	if err != nil {
		return nil, err
	}
	groups := make([]episodeCandidateGroup, 0)
	seen := make(map[string]int)
	namespaces := make(map[string]string)
	for _, row := range programmes {
		id := tunerRowText(row, "channel_id")
		channel := channels[id]
		namespace, known := namespaces[id]
		if !known {
			state, err := m.queries.tvGuideState(m.scope, channel, m.binding(id))
			if err != nil {
				return nil, err
			}
			namespace = digestText("guide-episode-evidence:" + m.queries.guideKey + ":" + api.JSString(state.id) + m.binding(id))[:32]
			namespaces[id] = namespace
		}
		if !jsEqual(row["namespace"], namespace) || needle != nil && !strings.Contains(tvProgrammeTitleKey(tunerRowText(row, "title")), needle.(string)) {
			continue
		}
		floor, visible, err := m.visible(channel)
		if err != nil {
			return nil, err
		}
		if !visible {
			continue
		}
		programme, err := m.storedProgramme(row, floor)
		if err != nil {
			return nil, err
		}
		if programme.Restricted {
			continue
		}
		evidence, err := parseDVREpisodeEvidence(tunerRowText(row, "episode_evidence"))
		if err != nil {
			return nil, err
		}
		guard := episodeGuard(evidence)
		if guard.Status != "listed" && guard.Status != "absent" {
			continue
		}
		items, _ := scopedEpisodeIDs(evidence)
		for _, item := range items {
			identity := episodeIdentityKey(namespace, item)
			if index, exists := seen[identity]; exists {
				groups[index].value.Airings++
				continue
			}
			seen[identity] = len(groups)
			groups = append(groups, episodeCandidateGroup{
				key:      episodeCandidateKey{programme.Start, id, programme.ID, tunerRowInt(channel, "number"), int64(item.slot)},
				identity: identity,
				value: episodeCandidate{Handle: programme.ID + "." + api.JSString(float64(item.slot)), Class: item.kind,
					Broadcast: episodeBroadcast(channel, programme), Airings: 1},
			})
		}
	}
	return groups, nil
}
