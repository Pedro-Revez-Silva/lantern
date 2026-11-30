package routes

import (
	"cmp"
	"encoding/json"
	"fmt"
	"slices"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

const episodeRuleChanged = "This rule changed. Reload it and try again."
const episodeChannelChanged = "A chosen channel or its source changed since this review. Review the rule again."
const episodeRuleReviewGone = "This review is unavailable. Review the rule again."

type episodeDraftChannel struct {
	ID     string `json:"id"`
	Source string `json:"sourceKey"`
	Name   string `json:"name"`
	Number int64  `json:"number"`
}

type episodeDraftMember struct {
	ID     string `json:"id"`
	Season int64  `json:"season"`
	Number int64  `json:"number"`
}

type reviewedEpisodeRuleDraft struct {
	Title    string                `json:"titleId"`
	Channels []episodeDraftChannel `json:"channels"`
	Scope    string                `json:"scope"`
	Episodes []episodeDraftMember  `json:"episodes"`
	Policy   string                `json:"policy"`
	Before   int                   `json:"before"`
	After    int                   `json:"after"`
	Priority int                   `json:"priority"`
}

type episodeRuleProposal struct {
	draft    reviewedEpisodeRuleDraft
	channels []string
	episodes []string
	rule     string
	revision int64
}

func episodeStringList(limit int, item api.Check) api.Check {
	return func(value any) (any, bool) {
		array, ok := value.([]any)
		if !ok || len(array) == 0 || len(array) > limit {
			return nil, false
		}
		items := make([]string, 0, len(array))
		for _, raw := range array {
			v, ok := item(raw)
			if !ok || slices.Contains(items, v.(string)) {
				return nil, false
			}
			items = append(items, v.(string))
		}
		return items, true
	}
}

func episodeScopeInput(value any) (any, bool) {
	obj, ok := value.(*jsjson.Object)
	if !ok {
		return nil, false
	}
	kind, _ := obj.Get("kind")
	if kind == "all" {
		return []string{}, obj.Len() == 1
	}
	if kind != "episodes" || obj.Len() != 2 {
		return nil, false
	}
	list, _ := obj.Get("episodeIds")
	return episodeStringList(50, api.Text(api.Length(1, 100)))(list)
}

func parseEpisodeRuleProposal(r *api.Request) (episodeRuleProposal, error) {
	proposal := episodeRuleProposal{}
	require := func(field api.Field) api.Field { field.Optional = false; return field }
	input, err := shaped(r, true, []api.Field{
		{Name: "titleId", Check: api.Text(api.Length(1, 100))},
		{Name: "channelIds", Check: episodeStringList(16, api.Text(api.Matches(tvProgrammeChannelID)))},
		{Name: "scope", Check: episodeScopeInput},
		require(ruleAirings), require(ruleBefore), require(ruleAfter), require(rulePriority),
		{Name: "ruleId", Check: api.Text(api.Matches(tunerPreviewID)), Optional: true}, ruleRevision,
	})
	if err != nil {
		return proposal, err
	}
	if input.present("ruleId") != input.present("expectedRevision") {
		return proposal, api.Fail(400, api.MessageInvalidFields)
	}
	proposal.channels = input.value("channelIds").([]string)
	proposal.episodes = input.value("scope").([]string)
	proposal.rule = input.text("ruleId")
	proposal.revision = int64(api.Number(input.value("expectedRevision")))
	proposal.draft = reviewedEpisodeRuleDraft{
		Title: input.text("titleId"), Scope: "all", Policy: input.text("airingPolicy"),
		Before: int(api.Number(input.value("paddingBeforeSeconds"))), After: int(api.Number(input.value("paddingAfterSeconds"))),
		Priority: int(api.Number(input.value("priority"))), Episodes: []episodeDraftMember{}, Channels: []episodeDraftChannel{},
	}
	if len(proposal.episodes) > 0 {
		proposal.draft.Scope = "episodes"
	}
	return proposal, nil
}

type episodeSeriesName struct {
	ID   any `json:"id"`
	Name any `json:"name"`
}

func episodeSeries(s *api.Scope, title string, scoped bool) (media.Row, error) {
	row, err := firstRow(s, "SELECT * FROM titles WHERE id=? AND kind='series' AND sample=0", title)
	if err != nil {
		return nil, err
	}
	visible := row != nil && s.AgeAllows(row["age_rating"])
	if visible && scoped {
		visible, err = s.LibraryAllows(row["id"].JS())
		if err != nil {
			return nil, err
		}
	}
	if !visible {
		return nil, api.Fail(404, "This series is not available for this profile.")
	}
	return row, nil
}

func (d *DVRCapture) channelForEpisodeReview(s *api.Scope, id string) (episodeDraftChannel, error) {
	out := episodeDraftChannel{}
	channel, _, binding, err := d.ruleChannel(s, id)
	if err != nil {
		return out, err
	}
	guide, err := d.live.env.tvGuideState(s, channel, d.live.catalog.selection.binding(id))
	if err != nil {
		return out, err
	}
	if guide.status != "matched" {
		return out, api.Fail(409, tunerRowText(channel, "name")+" needs a current, matched guide before it can be used.")
	}
	return episodeDraftChannel{id, binding, tunerRowText(channel, "name"), tunerRowInt(channel, "number")}, nil
}

func (d *DVRCapture) populateEpisodeDraft(s *api.Scope, proposal episodeRuleProposal) (reviewedEpisodeRuleDraft, media.Row, media.Row, error) {
	draft := proposal.draft
	owner, err := ruleOwner(s, s.Profile.ID)
	if err != nil {
		return draft, nil, nil, err
	}
	act := s.As(owner)
	series, err := episodeSeries(act, draft.Title, false)
	if err != nil {
		return draft, nil, nil, err
	}
	for _, id := range proposal.channels {
		channel, err := d.channelForEpisodeReview(act, id)
		if err != nil {
			return draft, nil, nil, err
		}
		draft.Channels = append(draft.Channels, channel)
	}
	slices.SortFunc(draft.Channels, func(a, b episodeDraftChannel) int {
		return cmp.Or(cmp.Compare(a.Number, b.Number), compareTunerKeys(a.ID, b.ID))
	})
	for _, id := range proposal.episodes {
		row, err := firstRow(act, "SELECT * FROM episodes WHERE id=? AND title_id=?", id, draft.Title)
		if err != nil {
			return draft, nil, nil, err
		}
		if row == nil {
			return draft, nil, nil, api.Fail(400, "Choose existing episodes of this series.")
		}
		draft.Episodes = append(draft.Episodes, episodeDraftMember{id, tunerRowInt(row, "season"), tunerRowInt(row, "number")})
	}
	slices.SortFunc(draft.Episodes, func(a, b episodeDraftMember) int {
		return cmp.Or(cmp.Compare(a.Season, b.Season), cmp.Compare(a.Number, b.Number), compareTunerKeys(a.ID, b.ID))
	})
	var prior media.Row
	if proposal.rule != "" {
		prior, err = ownEpisodeRule(act, proposal.rule)
		switch {
		case err != nil:
			return draft, nil, nil, err
		case tunerRowInt(prior, "revision") != proposal.revision:
			return draft, nil, nil, api.Fail(409, episodeRuleChanged)
		case !jsEqual(prior["title_id"], draft.Title):
			return draft, nil, nil, api.Fail(400, "A rule keeps its series.")
		}
	} else if err := checkDVRRuleLimit(act, s.Profile.ID); err != nil {
		return draft, nil, nil, err
	}
	return draft, series, prior, nil
}

func checkDVRRuleLimit(q recordingQueries, profile string) error {
	count, err := ownedDVRRules(q, profile)
	if err == nil && count >= 25 {
		return api.Fail(409, "This profile already has 25 recording rules. Delete one first.")
	}
	return err
}

type episodeDraftChannelView struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Number int64  `json:"number"`
}

type episodeRulePrevious struct {
	Enabled  bool                     `json:"enabled"`
	Revision any                      `json:"revision"`
	Scope    episodeRuleScopeView     `json:"scope"`
	Channels []episodeRuleChannelView `json:"channels"`
}

type episodeRulePreviewDTO struct {
	ID       string                    `json:"id"`
	Digest   string                    `json:"digest"`
	Created  int64                     `json:"createdAt"`
	Expires  int64                     `json:"expiresAt"`
	Rule     any                       `json:"ruleId"`
	Revision any                       `json:"baseRevision"`
	Series   episodeSeriesName         `json:"series"`
	Channels []episodeDraftChannelView `json:"channels"`
	Scope    episodeRuleScopeView      `json:"scope"`
	Policy   string                    `json:"airingPolicy"`
	Before   int                       `json:"paddingBeforeSeconds"`
	After    int                       `json:"paddingAfterSeconds"`
	Priority int                       `json:"priority"`
	Linked   int                       `json:"linkedEpisodes"`
	Previous *episodeRulePrevious      `json:"previous"`
}

func pruneDVRPreviews(w *api.Writing, table string, limit int, now int64) error {
	if _, err := w.Exec("DELETE FROM "+table+" WHERE expires_at<? AND (confirmed_at IS NULL OR confirmed_at<?)", now, now-86400000); err != nil {
		return err
	}
	if _, err := w.Exec("DELETE FROM "+table+" WHERE profile_id=? AND confirmed_at IS NULL", w.Profile.ID); err != nil {
		return err
	}
	_, err := w.Exec("DELETE FROM "+table+" WHERE confirmed_at IS NULL AND id NOT IN (SELECT id FROM "+table+
		" WHERE confirmed_at IS NULL ORDER BY created_at DESC LIMIT ?)", limit-1)
	return err
}

func (d *DVRCapture) previewEpisodeRule(r *api.Request) (api.Response, error) {
	proposal, err := parseEpisodeRuleProposal(r)
	if err != nil {
		return api.Response{}, err
	}
	if !d.live.env.recordsConfig {
		return api.Response{}, api.Fail(409, media.MessageArchiveUnconfigured)
	}
	if err := r.Read(func(s *api.Scope) error {
		owner, err := ruleOwner(s, s.Profile.ID)
		if err != nil {
			return err
		}
		_, err = episodeSeries(s.As(owner), proposal.draft.Title, false)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	if err := d.refreshRuleSource(r); err != nil {
		return api.Response{}, err
	}
	now, preview := r.Now(), newID()
	expires := now + 600000
	var draft reviewedEpisodeRuleDraft
	var prior, series media.Row
	var digest string
	err = r.Write(func(w *api.Writing) error {
		var err error
		draft, series, prior, err = d.populateEpisodeDraft(&w.Scope, proposal)
		if err != nil {
			return err
		}
		raw, err := jsjson.Marshal(draft)
		if err != nil {
			return err
		}
		bound, err := jsjson.Marshal([]any{"episode-rule-v1", preview, w.Profile.ID, w.Profile.AccountID,
			prior["id"].JS(), prior["revision"].JS(), string(raw), expires})
		if err != nil {
			return err
		}
		digest = digestText(string(bound))
		if err := pruneDVRPreviews(w, "dvr_episode_rule_previews", 100, now); err != nil {
			return err
		}
		_, err = w.Exec(`INSERT INTO dvr_episode_rule_previews (id,digest,profile_id,account_id,rule_id,base_revision,draft,created_at,expires_at)
			VALUES (?,?,?,?,?,?,?,?,?)`, preview, digest, w.Profile.ID, w.Profile.AccountID, prior["id"].JS(), prior["revision"].JS(), string(raw), now, expires)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	out := episodeRulePreviewDTO{
		ID: preview, Digest: digest, Created: now, Expires: expires, Rule: prior["id"].JS(), Revision: prior["revision"].JS(),
		Series: episodeSeriesName{series["id"].JS(), series["name"].JS()}, Scope: episodeRuleScopeView{Kind: draft.Scope},
		Policy: draft.Policy, Before: draft.Before, After: draft.After, Priority: draft.Priority, Channels: []episodeDraftChannelView{},
	}
	for _, c := range draft.Channels {
		out.Channels = append(out.Channels, episodeDraftChannelView{c.ID, c.Name, c.Number})
	}
	err = r.Read(func(s *api.Scope) error {
		var allowed []string
		if draft.Scope == "episodes" {
			allowed = make([]string, 0, len(draft.Episodes))
			facts := make([]nativeEpisodeFacts, 0, len(draft.Episodes))
			for _, row := range draft.Episodes {
				episode, err := nativeDVRFacts(s, row.ID)
				if err != nil {
					return err
				}
				if episode != nil {
					facts = append(facts, *episode)
					allowed = append(allowed, row.ID)
				}
			}
			out.Scope.Episodes, out.Scope.Missing = jsjson.Some(facts), jsjson.Some(len(draft.Episodes)-len(facts))
		}
		if prior != nil {
			view, err := d.dvrEpisodeRuleDTO(s, prior, 0)
			if err != nil {
				return err
			}
			out.Previous = &episodeRulePrevious{view.Enabled, view.Revision, view.Scope, view.Channels}
		}
		var err error
		out.Linked, err = usableDVREpisodes(s, draft.Title, allowed)
		return err
	})
	return api.Response{Status: 201, Body: out}, err
}

func usableDVREpisodes(q recordingQueries, title string, limit []string) (int, error) {
	rows, err := scanRows(q, "SELECT * FROM dvr_episode_links WHERE title_id=? AND state='current' ORDER BY id LIMIT 5000", title)
	if err != nil {
		return 0, err
	}
	seen := make(map[string]bool)
	for _, row := range rows {
		episode := tunerRowText(row, "episode_id")
		if seen[episode] || limit != nil && !slices.Contains(limit, episode) {
			continue
		}
		native, _, err := linkedDVREpisode(q, row)
		if err != nil {
			return 0, err
		}
		if native != nil {
			seen[episode] = true
		}
	}
	return len(seen), nil
}

func episodeConfirmation(r *api.Request) (string, error) {
	input, err := shaped(r, true, []api.Field{
		{Name: "digest", Check: api.Text(api.Matches(dvrRevision))},
		{Name: "acknowledge", Check: func(v any) (any, bool) { return v, v == true }},
	})
	if err != nil {
		return "", err
	}
	return input.text("digest"), nil
}

func (d *DVRCapture) confirmEpisodeRule(r *api.Request, id string) (api.Response, error) {
	if !tunerPreviewID.MatchString(id) {
		return api.Response{}, api.Fail(404, episodeRuleReviewGone)
	}
	digest, err := episodeConfirmation(r)
	if err != nil {
		return api.Response{}, err
	}
	var pending bool
	err = r.Read(func(s *api.Scope) error {
		row, err := firstRow(s, "SELECT confirmed_at FROM dvr_episode_rule_previews WHERE id=? AND profile_id=?", id, s.Profile.ID)
		pending = row != nil && row["confirmed_at"].IsNull()
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if pending {
		if err := d.refreshRuleSource(r); err != nil {
			return api.Response{}, err
		}
	}
	var rule string
	var replayed bool
	err = r.Write(func(w *api.Writing) error {
		row, err := firstRow(w, "SELECT * FROM dvr_episode_rule_previews WHERE id=? AND profile_id=? AND account_id=?", id, w.Profile.ID, w.Profile.AccountID)
		if err != nil {
			return err
		}
		switch {
		case row == nil:
			return api.Fail(404, episodeRuleReviewGone)
		case !jsEqual(row["digest"], digest):
			return api.Fail(409, "This review does not match. Review the rule again.")
		case !row["confirmed_at"].IsNull():
			replayed = true
			return nil
		case tunerRowInt(row, "expires_at") <= w.Now():
			return api.Fail(409, "This review expired. Review the rule again.")
		}
		owner, err := ruleOwner(&w.Scope, w.Profile.ID)
		if err != nil {
			return err
		}
		var draft reviewedEpisodeRuleDraft
		if json.Unmarshal([]byte(tunerRowText(row, "draft")), &draft) != nil || !draft.valid() {
			return api.ErrUnproven
		}
		act := w.As(owner)
		if err := d.recheckEpisodeDraft(&act.Scope, draft); err != nil {
			return err
		}
		rule, err = d.publishEpisodeRule(act, row, draft)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if !replayed {
		if _, err := d.DispatchEpisodeRule(r.Context(), rule); err != nil {
			return api.Response{}, err
		}
		d.episodeRules.Wake()
	}
	return d.episodeRuleReceipt(r, id, replayed)
}

func (d reviewedEpisodeRuleDraft) valid() bool {
	return d.Title != "" && len(d.Channels) >= 1 && len(d.Channels) <= 16 &&
		(d.Scope == "all" && len(d.Episodes) == 0 || d.Scope == "episodes" && len(d.Episodes) >= 1 && len(d.Episodes) <= 50) &&
		(d.Policy == ruleAiringsAll || d.Policy == ruleAiringsNew) && d.Before >= 0 && d.Before <= 1800 &&
		d.After >= 0 && d.After <= 3600 && d.Priority >= 0 && d.Priority <= 100
}

func (d *DVRCapture) recheckEpisodeDraft(s *api.Scope, draft reviewedEpisodeRuleDraft) error {
	if _, err := episodeSeries(s, draft.Title, false); err != nil {
		return err
	}
	for _, expected := range draft.Channels {
		now, err := d.channelForEpisodeReview(s, expected.ID)
		if err != nil || now.Source != expected.Source {
			return api.Fail(409, episodeChannelChanged)
		}
	}
	for _, e := range draft.Episodes {
		row, err := firstRow(s, "SELECT 1 FROM episodes WHERE id=? AND title_id=? AND season=? AND number=?", e.ID, draft.Title, e.Season, e.Number)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(409, "A chosen episode changed since this review. Review the rule again.")
		}
	}
	return nil
}

func (d *DVRCapture) publishEpisodeRule(w *api.Writing, review media.Row, draft reviewedEpisodeRuleDraft) (string, error) {
	id := tunerRowText(review, "rule_id")
	revision, now := int64(1), w.Now()
	outcome, event, message := "created", "created", ""
	var err error
	if id == "" {
		if err := checkDVRRuleLimit(w, w.Profile.ID); err != nil {
			return "", err
		}
		id = newID()
		_, err = w.Exec(`INSERT INTO dvr_episode_rules (id,profile_id,title_id,scope,airing_policy,padding_before,
			padding_after,priority,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
			id, w.Profile.ID, draft.Title, draft.Scope, draft.Policy, draft.Before, draft.After, draft.Priority, now, now)
		plural := "s"
		if len(draft.Channels) == 1 {
			plural = ""
		}
		message = fmt.Sprintf("Rule created for reviewed episode links on %d channel%s with priority %d. Airings: %s.",
			len(draft.Channels), plural, draft.Priority, rulePolicyLabel(draft.Policy))
	} else {
		prior, err := firstRow(w, "SELECT * FROM dvr_episode_rules WHERE id=? AND profile_id=?", id, w.Profile.ID)
		if err != nil {
			return "", err
		}
		if prior == nil || prior["revision"].JS() != review["base_revision"].JS() {
			return "", api.Fail(409, episodeRuleChanged)
		}
		revision = tunerRowInt(prior, "revision") + 1
		if _, err := w.Exec(`UPDATE dvr_episode_rules SET scope=?,airing_policy=?,padding_before=?,padding_after=?,priority=?,
			enabled=1,status='active',message='',revision=?,updated_at=?,evaluated_at=0 WHERE id=?`,
			draft.Scope, draft.Policy, draft.Before, draft.After, draft.Priority, revision, now, id); err != nil {
			return "", err
		}
		for _, table := range []string{"dvr_episode_rule_channels", "dvr_episode_rule_episodes"} {
			if _, err := w.Exec("DELETE FROM "+table+" WHERE rule_id=?", id); err != nil {
				return "", err
			}
		}
		outcome, event, message = "updated", "edited", "Rule changed"
		if !prior["enabled"].Truthy() {
			event, message = "enabled", "Rule enabled"
		}
		message += " after review and bound to the chosen channels’ current sources. Existing schedules, captures and history keep the identity they were created with."
	}
	if err != nil {
		return "", err
	}
	if err := recordEpisodeRuleEvent(w, id, event, message); err != nil {
		return "", err
	}
	for _, ch := range draft.Channels {
		if _, err := w.Exec("INSERT INTO dvr_episode_rule_channels VALUES (?,?,?)", id, ch.ID, ch.Source); err != nil {
			return "", err
		}
	}
	for _, ep := range draft.Episodes {
		if _, err := w.Exec("INSERT INTO dvr_episode_rule_episodes VALUES (?,?,?,?)", id, ep.ID, ep.Season, ep.Number); err != nil {
			return "", err
		}
	}
	_, err = w.Exec(`UPDATE dvr_episode_rule_previews SET confirmed_at=?,outcome=?,result_rule_id=?,result_revision=? WHERE id=?`,
		now, outcome, id, revision, review["id"].JS())
	return id, err
}

func (d *DVRCapture) episodeRuleReceipt(r *api.Request, id string, replayed bool) (api.Response, error) {
	out := struct {
		Replayed   bool             `json:"replayed"`
		Outcome    any              `json:"outcome"`
		Rule       *episodeRuleView `json:"rule"`
		Superseded bool             `json:"superseded"`
	}{Replayed: replayed}
	err := r.Read(func(s *api.Scope) error {
		receipt, err := firstRow(s, "SELECT * FROM dvr_episode_rule_previews WHERE id=? AND profile_id=? AND account_id=?", id, s.Profile.ID, s.Profile.AccountID)
		if err != nil {
			return err
		}
		if receipt == nil {
			return api.Fail(404, episodeRuleReviewGone)
		}
		out.Outcome = receipt["outcome"].JS()
		row, err := firstRow(s, "SELECT * FROM dvr_episode_rules WHERE id=? AND profile_id=?", receipt["result_rule_id"].JS(), s.Profile.ID)
		if err != nil {
			return err
		}
		out.Superseded = row == nil || row["revision"].JS() != receipt["result_revision"].JS()
		if row != nil {
			view, err := d.dvrEpisodeRuleDTO(s, row, 50)
			out.Rule = &view
			return err
		}
		return nil
	})
	return api.JSON(out), err
}
