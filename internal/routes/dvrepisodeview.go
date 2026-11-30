package routes

import (
	"fmt"
	"net/http"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

const episodeRuleUnavailable = ruleUnavailable

type nativeEpisodeView struct {
	ID     any `json:"episodeId"`
	Season any `json:"season"`
	Number any `json:"number"`
	Name   any `json:"name"`
}

type nativeEpisodeFacts struct {
	Title  any `json:"titleId"`
	Series any `json:"seriesName"`
	nativeEpisodeView
}

type episodeRuleScopeView struct {
	Kind     string                                `json:"kind"`
	Episodes jsjson.Optional[[]nativeEpisodeFacts] `json:"episodes"`
	Missing  jsjson.Optional[int]                  `json:"missing"`
}

type episodeRuleChannelView struct {
	ID      any  `json:"id"`
	Name    any  `json:"name"`
	Number  any  `json:"number"`
	Current bool `json:"current"`
}

type episodeRuleMatchView struct {
	ID             any                `json:"id"`
	Programme      any                `json:"programmeId"`
	Channel        any                `json:"channelName"`
	Title          any                `json:"title"`
	Start          any                `json:"startsAt"`
	End            any                `json:"endsAt"`
	Episode        *nativeEpisodeView `json:"episode"`
	State          any                `json:"state"`
	Message        any                `json:"message"`
	Recording      any                `json:"recordingId"`
	RecordingState any                `json:"recordingState"`
	Restricted     bool               `json:"restricted"`
	Updated        any                `json:"updatedAt"`
}

type episodeRuleView struct {
	ID           any                      `json:"id"`
	Title        any                      `json:"titleId"`
	Series       any                      `json:"seriesName"`
	Enabled      bool                     `json:"enabled"`
	Status       any                      `json:"status"`
	Message      any                      `json:"message"`
	Scope        episodeRuleScopeView     `json:"scope"`
	Channels     []episodeRuleChannelView `json:"channels"`
	AiringPolicy string                   `json:"airingPolicy"`
	Before       any                      `json:"paddingBeforeSeconds"`
	After        any                      `json:"paddingAfterSeconds"`
	Priority     any                      `json:"priority"`
	Revision     any                      `json:"revision"`
	Created      any                      `json:"createdAt"`
	Updated      any                      `json:"updatedAt"`
	Evaluated    any                      `json:"evaluatedAt"`
	Scheduled    int                      `json:"scheduledCount"`
	Matches      []episodeRuleMatchView   `json:"matches"`
	Events       []recordingEvent         `json:"events"`
}

func nativeDVRFacts(q recordingQueries, episode any) (*nativeEpisodeFacts, error) {
	if episode == nil {
		return nil, nil
	}
	row, err := firstRow(q, `SELECT e.*,t.name series_name FROM episodes e JOIN titles t ON t.id=e.title_id
		WHERE e.id=? AND t.kind='series'`, episode)
	if err != nil || row == nil {
		return nil, err
	}
	return &nativeEpisodeFacts{Title: row["title_id"].JS(), Series: row["series_name"].JS(),
		nativeEpisodeView: nativeEpisodeView{ID: row["id"].JS(), Season: row["season"].JS(), Number: row["number"].JS(), Name: row["name"].JS()}}, nil
}

func ownEpisodeRule(s *api.Scope, id string) (media.Row, error) {
	row, err := firstRow(s, "SELECT * FROM dvr_episode_rules WHERE id=? AND profile_id=?", id, s.Profile.ID)
	if s.Profile.AccountID == api.DemoHousehold || row == nil && err == nil {
		return nil, api.Fail(404, episodeRuleUnavailable)
	}
	return row, err
}

func dvrTextOr(row media.Row, column, fallback string) any {
	if value := row[column].JS(); value != nil {
		return value
	}
	return fallback
}

func (d *DVRCapture) episodeChannelViews(q recordingQueries, rule media.Row) ([]episodeRuleChannelView, error) {
	rows, err := scanRows(q, `SELECT c.channel_id,c.source_key,t.name,t.number,t.present,t.sample FROM dvr_episode_rule_channels c
		LEFT JOIN tv_channels t ON t.id=c.channel_id WHERE c.rule_id=? ORDER BY t.number,c.channel_id`, rule["id"].JS())
	if err != nil {
		return nil, err
	}
	out := make([]episodeRuleChannelView, 0, len(rows))
	for _, row := range rows {
		channel := tunerRowText(row, "channel_id")
		key, err := d.currentRuleBinding(q, channel)
		if err != nil {
			return nil, err
		}
		view := episodeRuleChannelView{ID: channel, Name: dvrTextOr(row, "name", "Unavailable channel"),
			Number: tunerRowInt(row, "number"), Current: row["present"].Truthy() && !row["sample"].Truthy() && key != "" && jsEqual(row["source_key"], key)}
		out = append(out, view)
	}
	return out, nil
}

func episodeScopeView(q recordingQueries, rule media.Row) (episodeRuleScopeView, error) {
	if !jsEqual(rule["scope"], "episodes") {
		return episodeRuleScopeView{Kind: "all"}, nil
	}
	rows, err := scanRows(q, "SELECT * FROM dvr_episode_rule_episodes WHERE rule_id=? ORDER BY season,number,episode_id", rule["id"].JS())
	out := episodeRuleScopeView{Kind: "episodes"}
	if err != nil {
		return out, err
	}
	native := make([]nativeEpisodeFacts, 0, len(rows))
	missing := 0
	for _, row := range rows {
		facts, err := nativeDVRFacts(q, row["episode_id"].JS())
		if err != nil {
			return out, err
		}
		if facts != nil && facts.Title == rule["title_id"].JS() && facts.Season == row["season"].JS() && facts.Number == row["number"].JS() {
			native = append(native, *facts)
		} else {
			missing++
		}
	}
	out.Episodes, out.Missing = jsjson.Some(native), jsjson.Some(missing)
	return out, nil
}

func dvrEpisodeMatchDTO(s *api.Scope, row media.Row) (episodeRuleMatchView, error) {
	channel, err := firstRow(s, "SELECT name FROM tv_channels WHERE id=?", row["channel_id"].JS())
	if err != nil {
		return episodeRuleMatchView{}, err
	}
	facts, err := nativeDVRFacts(s, row["episode_id"].JS())
	if err != nil {
		return episodeRuleMatchView{}, err
	}
	view := episodeRuleMatchView{
		ID: row["id"].JS(), Programme: row["programme_id"].JS(), Channel: dvrTextOr(channel, "name", "Unavailable channel"),
		Title: row["title"].JS(), Start: row["starts_at"].JS(), End: row["ends_at"].JS(), State: row["state"].JS(),
		Message: row["message"].JS(), Recording: row["recording_id"].JS(), Updated: row["updated_at"].JS(),
	}
	if facts != nil {
		view.Episode = &facts.nativeEpisodeView
	}
	if !recordingAllowed(s.Profile, row["age_rating"].JS()) {
		view.Restricted, view.Programme, view.Title = true, nil, "Restricted programme"
	}
	if row["recording_id"].Truthy() {
		recording, err := firstRow(s, "SELECT state FROM dvr_recordings WHERE id=?", row["recording_id"].JS())
		if err != nil {
			return view, err
		}
		view.RecordingState = recording["state"].JS()
	}
	return view, nil
}

func (d *DVRCapture) dvrEpisodeRuleDTO(s *api.Scope, row media.Row, limit int) (episodeRuleView, error) {
	id := row["id"].JS()
	title, err := firstRow(s, "SELECT name FROM titles WHERE id=?", row["title_id"].JS())
	if err != nil {
		return episodeRuleView{}, err
	}
	view := episodeRuleView{ID: id, Title: row["title_id"].JS(), Series: dvrTextOr(title, "name", "Unavailable series"),
		Enabled: row["enabled"].Truthy(), Status: row["status"].JS(), Message: row["message"].JS(),
		AiringPolicy: displayRulePolicy(row), Before: row["padding_before"].JS(), After: row["padding_after"].JS(),
		Priority: row["priority"].JS(), Revision: row["revision"].JS(), Created: row["created_at"].JS(), Updated: row["updated_at"].JS(),
		Matches: []episodeRuleMatchView{}, Events: []recordingEvent{},
	}
	if !view.Enabled {
		view.Status = "disabled"
	}
	if row["evaluated_at"].Truthy() {
		view.Evaluated = row["evaluated_at"].JS()
	}
	view.Scope, err = episodeScopeView(s, row)
	if err != nil {
		return view, err
	}
	view.Channels, err = d.episodeChannelViews(s, row)
	if err != nil {
		return view, err
	}
	matches, err := scanRows(s, `SELECT * FROM dvr_episode_rule_matches WHERE rule_id=? ORDER BY (ends_at<=?),
		CASE WHEN ends_at>? THEN starts_at ELSE -starts_at END,id LIMIT ?`, id, s.Now(), s.Now(), limit)
	if err != nil {
		return view, err
	}
	for _, row := range matches {
		match, err := dvrEpisodeMatchDTO(s, row)
		if err != nil {
			return view, err
		}
		view.Matches = append(view.Matches, match)
	}
	events, err := scanRows(s, "SELECT kind,message,at FROM dvr_episode_rule_events WHERE rule_id=? ORDER BY at DESC,rowid DESC LIMIT 10", id)
	if err != nil {
		return view, err
	}
	for _, row := range events {
		view.Events = append(view.Events, recordingEvent{row["kind"].JS(), row["message"].JS(), row["at"].JS()})
	}
	err = s.QueryRow(`SELECT COUNT(*) FROM dvr_episode_rule_matches m JOIN dvr_recordings r ON r.id=m.recording_id
		WHERE m.rule_id=? AND m.state='scheduled' AND r.state IN ('scheduled','recording')`, id).Scan(&view.Scheduled)
	return view, err
}

func episodeRouteQuery(r *api.Request, allow ...string) (map[string]string, error) {
	out := make(map[string]string)
	for _, pair := range r.SearchPairs() {
		name, value := pair[0], pair[1]
		valid := name == "profile"
		for _, field := range allow {
			valid = valid || field == name
		}
		if !valid {
			return nil, api.Fail(400, "Unknown parameter.")
		}
		if _, exists := out[name]; exists {
			return nil, api.Fail(400, "Send each parameter once.")
		}
		out[name] = value
	}
	return out, nil
}

func (d *DVRCapture) listEpisodeRules(r *api.Request) (api.Response, error) {
	query, err := episodeRouteQuery(r, "titleId")
	if err != nil {
		return api.Response{}, err
	}
	var title any
	if id, found := query["titleId"]; found {
		title = id
	}
	out := struct {
		Configured bool              `json:"configured"`
		CanRecord  bool              `json:"canRecord"`
		Items      []episodeRuleView `json:"items"`
		Used       int               `json:"used"`
		Limit      int               `json:"limit"`
	}{Items: []episodeRuleView{}, Limit: 25}
	err = r.Read(func(s *api.Scope) error {
		if s.Profile.AccountID == api.DemoHousehold {
			return nil
		}
		out.Configured, out.CanRecord = d.live.env.recordsConfig, s.Profile.CanRecord
		rows, err := scanRows(s, `SELECT * FROM dvr_episode_rules WHERE profile_id=? AND (? IS NULL OR title_id=?)
			ORDER BY created_at DESC,id LIMIT 25`, s.Profile.ID, title, title)
		if err != nil {
			return err
		}
		for _, row := range rows {
			view, err := d.dvrEpisodeRuleDTO(s, row, 5)
			if err != nil {
				return err
			}
			out.Items = append(out.Items, view)
		}
		out.Used, err = ownedDVRRules(s, s.Profile.ID)
		return err
	})
	return api.JSON(out), err
}

func (d *DVRCapture) episodeRuleDetails(r *api.Request, rule string) (api.Response, error) {
	var view episodeRuleView
	err := r.Read(func(s *api.Scope) error {
		row, err := ownEpisodeRule(s, rule)
		if err != nil {
			return err
		}
		view, err = d.dvrEpisodeRuleDTO(s, row, 50)
		return err
	})
	return api.JSON(view), err
}

func (d *DVRCapture) episodeRuleHTTP(r *api.Request) (api.Response, error) {
	method := r.HTTP.Method
	rate := 30
	if method == http.MethodGet {
		rate = 120
	}
	if err := r.RateLimit("dvr-episodes:"+r.Device, rate); err != nil {
		return api.Response{}, err
	}
	path := strings.Split(r.Param("episodeRulePath"), "/")
	if method == http.MethodGet {
		if len(path) == 1 && path[0] == "" {
			return d.listEpisodeRules(r)
		}
		if len(path) == 1 && tunerPreviewID.MatchString(path[0]) {
			if _, err := episodeRouteQuery(r); err != nil {
				return api.Response{}, err
			}
			return d.episodeRuleDetails(r, path[0])
		}
	}
	if method == http.MethodPost && path[0] == "previews" {
		if len(path) == 1 {
			return d.previewEpisodeRule(r)
		}
		if len(path) == 3 && path[2] == "confirm" {
			return d.confirmEpisodeRule(r, path[1])
		}
	}
	if method == http.MethodPost && len(path) == 2 && tunerPreviewID.MatchString(path[0]) {
		switch path[1] {
		case "disable", "delete":
			return d.stopEpisodeRule(r, path[0], path[1] == "delete")
		case "evaluate":
			if _, err := shaped(r, true, nil); err != nil {
				return api.Response{}, err
			}
			return d.evaluateEpisodeRuleHTTP(r, path[0])
		}
	}
	return api.Response{}, api.Fail(404, "Unknown native-episode endpoint.")
}

func (d *DVRCapture) evaluateEpisodeRuleHTTP(r *api.Request, id string) (api.Response, error) {
	err := r.Read(func(s *api.Scope) error {
		row, err := ownEpisodeRule(s, id)
		if err == nil && !row["enabled"].Truthy() {
			return api.Fail(409, "Review and enable this rule before checking the guide.")
		}
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if _, err := d.DispatchEpisodeRule(r.Context(), id); err != nil {
		return api.Response{}, err
	}
	d.episodeRules.Wake()
	return d.episodeRuleDetails(r, id)
}

func (d *DVRCapture) stopEpisodeRule(r *api.Request, id string, remove bool) (api.Response, error) {
	requiredRevision := ruleRevision
	requiredRevision.Optional = false
	input, err := shaped(r, true, []api.Field{ruleCancel, requiredRevision})
	if err != nil {
		return api.Response{}, err
	}
	result := struct {
		OK      bool `json:"ok"`
		Stopped int  `json:"stopped"`
	}{OK: true}
	err = r.Write(func(w *api.Writing) error {
		row, err := ownEpisodeRule(&w.Scope, id)
		if err != nil {
			return err
		}
		if err := checkRuleRevision(row, input); err != nil {
			return err
		}
		if input.flag("cancelScheduled") {
			result.Stopped, err = stopUnstartedRuleRecordings(w, id, "dvr_episode_rule_matches")
			if err != nil {
				return err
			}
		}
		if remove {
			_, err := w.Exec("DELETE FROM dvr_episode_rules WHERE id=? AND profile_id=?", id, w.Profile.ID)
			return err
		}
		return disableStoredEpisodeRule(w, row, input.flag("cancelScheduled"), result.Stopped)
	})
	if err != nil {
		return api.Response{}, err
	}
	d.episodeRules.Wake()
	if remove {
		return api.JSON(result), nil
	}
	return d.episodeRuleDetails(r, id)
}

func disableStoredEpisodeRule(w *api.Writing, row media.Row, cancel bool, stopped int) error {
	id := tunerRowText(row, "id")
	message := "Disabled. Existing recordings, captures and history are kept."
	if cancel {
		plural := "s were"
		if stopped == 1 {
			plural = " was"
		}
		message = fmt.Sprintf("Disabled. %d unstarted recording%s stopped; captures and history are kept.", stopped, plural)
	}
	if _, err := w.Exec(`UPDATE dvr_episode_rules SET enabled=0,status='disabled',message=?,revision=revision+1,updated_at=? WHERE id=?`,
		message, w.Now(), id); err != nil {
		return err
	}
	if row["enabled"].Truthy() {
		if err := recordEpisodeRuleEvent(w, id, "disabled", "Rule disabled. Existing recordings and history are kept."); err != nil {
			return err
		}
	}
	if cancel {
		return recordEpisodeRuleEvent(w, id, "stopped", fmt.Sprintf("Stopped %d unstarted rule recording(s).", stopped))
	}
	return nil
}
