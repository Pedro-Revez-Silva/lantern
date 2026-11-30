package routes

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

func (d *DVRCapture) DispatchEpisodeRule(ctx context.Context, rule string) (DVRRuleEvaluation, error) {
	if d.episodeRules == nil {
		return DVRRuleEvaluation{}, errors.New("DVR episode rules have not started")
	}
	return d.episodeRules.Dispatch(ctx, rule)
}

type episodeRuleChannel struct {
	id, source string
	row        media.Row
	floor      any
}

type episodeRuleCheck struct {
	owner    api.Profile
	channels map[string]episodeRuleChannel
	problem  string
}

func (d *DVRCapture) checkEpisodeRule(s *api.Scope, rule media.Row) (episodeRuleCheck, error) {
	out := episodeRuleCheck{channels: make(map[string]episodeRuleChannel)}
	owner, err := ruleOwner(s, tunerRowText(rule, "profile_id"))
	if err != nil {
		var refusal *api.Error
		if errors.As(err, &refusal) {
			out.problem = refusal.Message
			return out, nil
		}
		return out, err
	}
	out.owner = owner
	if !jsEqual(rule["airing_policy"], ruleAiringsAll) && !jsEqual(rule["airing_policy"], ruleAiringsNew) {
		out.problem = "This rule’s airing policy is not supported here. Review the rule again."
		return out, nil
	}
	title, err := firstRow(s, "SELECT * FROM titles WHERE id=? AND kind='series' AND sample=0", rule["title_id"].JS())
	if err != nil {
		return out, err
	}
	if title == nil {
		out.problem = "The rule’s series is no longer in the catalogue."
		return out, nil
	}
	act := s.As(owner)
	if !act.AgeAllows(title["age_rating"]) {
		out.problem = episodeContentAccess
		return out, nil
	}
	channels, err := scanRows(s, `SELECT c.channel_id bound_channel,c.source_key bound_source,t.*
		FROM dvr_episode_rule_channels c LEFT JOIN tv_channels t ON c.channel_id=t.id
		WHERE c.rule_id=? ORDER BY t.number,c.channel_id`, rule["id"].JS())
	if err != nil {
		return out, err
	}
	if len(channels) == 0 {
		out.problem = "The rule has no channels. Review the rule again."
		return out, nil
	}
	for _, row := range channels {
		channel := tunerRowText(row, "bound_channel")
		if !row["present"].Truthy() || row["sample"].Truthy() || d.live.env.tv.Playlist == "" {
			out.problem = "A chosen channel is no longer available. Review the rule again."
			return out, nil
		}
		age, err := d.live.env.classificationAge(row)
		if err != nil {
			return out, err
		}
		if !recordingAllowed(owner, age) {
			out.problem = "A chosen channel is unavailable under the owner’s content limits."
			return out, nil
		}
		binding, err := d.currentRuleBinding(s, channel)
		if err != nil {
			return out, err
		}
		if binding == "" || !jsEqual(row["bound_source"], binding) {
			out.problem = "A chosen channel’s source changed or is unavailable. Review the rule and confirm it again to use the current source."
			return out, nil
		}
		out.channels[channel] = episodeRuleChannel{channel, binding, row, age}
	}
	return out, nil
}

func recordEpisodeRuleEvent(w tunerPolicyWriting, id, kind, message string) error {
	if _, err := w.Exec("INSERT INTO dvr_episode_rule_events VALUES (?,?,?,?,?)", newID(), id, kind, message, w.Now()); err != nil {
		return err
	}
	_, err := w.Exec(`DELETE FROM dvr_episode_rule_events WHERE rule_id=? AND id NOT IN
		(SELECT id FROM dvr_episode_rule_events WHERE rule_id=? ORDER BY at DESC,rowid DESC LIMIT 50)`, id, id)
	return err
}

func blockEpisodeRule(w *api.Writing, rule media.Row, reason string) error {
	id := tunerRowText(rule, "id")
	if !jsEqual(rule["status"], "blocked") || !jsEqual(rule["message"], reason) {
		if err := recordEpisodeRuleEvent(w, id, "blocked", reason); err != nil {
			return err
		}
	}
	_, err := w.Exec("UPDATE dvr_episode_rules SET status='blocked',message=?,evaluated_at=? WHERE id=?", reason, w.Now(), id)
	return err
}

type episodeRuleAiring struct {
	id, channel, episode, link, reason string
	start                              string
	number                             int64
}

type episodeRuleAirings struct {
	eligible    [][]episodeRuleAiring
	skipped     []episodeRuleAiring
	unavailable int
}

func (w *dvrRuleWorker) collectEpisodeAirings(s *api.Scope, rule media.Row, checked episodeRuleCheck) (episodeRuleAirings, error) {
	l := w.dvr.live
	out := episodeRuleAirings{}
	var channels []string
	for id, channel := range checked.channels {
		guide, err := l.env.tvGuideState(s, channel.row, l.catalog.selection.binding(id))
		if err != nil {
			return out, err
		}
		if guide.status == "matched" {
			channels = append(channels, id)
		} else {
			out.unavailable++
		}
	}
	if len(channels) == 0 {
		return out, nil
	}
	sortChannels, err := jsjson.Marshal(channels)
	if err != nil {
		return out, err
	}
	from, err := jsdate.ISOString(float64(s.Now()))
	if err != nil {
		return out, err
	}
	until, err := jsdate.ISOString(float64(s.Now() + 7*86400000 - 60000))
	if err != nil {
		return out, err
	}
	rows, err := scanRows(s, `SELECT p.*,r.ratings,e.namespace,e.evidence episode_evidence FROM tv_programmes p
		JOIN tv_programme_episode_evidence e ON p.id=e.programme_id
		LEFT JOIN tv_programme_ratings r ON p.id=r.programme_id
		WHERE p.channel_id IN (SELECT value FROM json_each(?)) AND p.starts_at>? AND p.starts_at<?
		ORDER BY p.starts_at,p.id LIMIT 2000`, string(sortChannels), from, until)
	if err != nil {
		return out, err
	}
	keys, err := scanRows(s, "SELECT identity_key FROM dvr_episode_links WHERE title_id=? AND state='current'", rule["title_id"].JS())
	if err != nil || len(keys) == 0 {
		return out, err
	}
	keySet := make(map[string]bool, len(keys))
	for _, row := range keys {
		keySet[tunerRowText(row, "identity_key")] = true
	}
	groups := make(map[string][]episodeRuleAiring)
	title := tunerRowText(rule, "title_id")
	for _, programme := range rows {
		evidence, err := parseDVREpisodeEvidence(tunerRowText(programme, "episode_evidence"))
		if err != nil {
			return out, err
		}
		items, _ := scopedEpisodeIDs(evidence)
		namespace := tunerRowText(programme, "namespace")
		if !slices.ContainsFunc(items, func(id scopedEpisodeIdentifier) bool { return keySet[episodeIdentityKey(namespace, id)] }) {
			continue
		}
		channel := checked.channels[tunerRowText(programme, "channel_id")]
		id := tunerRowText(programme, "id")
		identity, titles, reason, err := l.nativeEpisodeIdentity(s, channel.row, id)
		if err != nil {
			return out, err
		}
		airing := episodeRuleAiring{id: id, channel: channel.id, start: tunerRowText(programme, "starts_at"),
			number: tunerRowInt(channel.row, "number")}
		if reason != "" {
			if slices.Contains(titles, title) {
				airing.reason = reason
				out.skipped = append(out.skipped, airing)
			}
			continue
		}
		if !jsEqual(identity.title["id"], title) {
			continue
		}
		airing.episode, airing.link = tunerRowText(identity.episode, "id"), tunerRowText(identity.link, "id")
		inScope, err := episodeRuleIncludes(s, rule, airing.episode)
		if err != nil {
			return out, err
		}
		if !inScope {
			continue
		}
		_, _, airing.reason, err = w.episodeAiringEligibility(s, rule, checked.owner, channel, programme)
		if err != nil {
			return out, err
		}
		if airing.reason != "" {
			out.skipped = append(out.skipped, airing)
		} else {
			groups[airing.episode] = append(groups[airing.episode], airing)
		}
	}
	for _, airings := range groups {
		slices.SortFunc(airings, func(a, b episodeRuleAiring) int {
			return cmp.Or(cmp.Compare(a.start, b.start), cmp.Compare(a.number, b.number),
				compareTunerKeys(a.channel, b.channel), compareTunerKeys(a.id, b.id))
		})
		out.eligible = append(out.eligible, airings)
	}
	slices.SortFunc(out.eligible, func(a, b []episodeRuleAiring) int {
		return cmp.Or(cmp.Compare(a[0].start, b[0].start), compareTunerKeys(a[0].episode, b[0].episode))
	})
	return out, nil
}

func episodeRuleIncludes(q recordingQueries, rule media.Row, episode string) (bool, error) {
	if !jsEqual(rule["scope"], "episodes") {
		return true, nil
	}
	found, err := firstRow(q, "SELECT 1 FROM dvr_episode_rule_episodes WHERE rule_id=? AND episode_id=?", rule["id"].JS(), episode)
	return found != nil, err
}

func (w *dvrRuleWorker) episodeAiringEligibility(q recordingQueries, rule media.Row, owner api.Profile, channel episodeRuleChannel, airing media.Row) (age any, namespace, reason string, err error) {
	age, err = w.dvr.live.env.programmeAge(q, channel.floor, airing)
	if err != nil {
		return age, "", "", err
	}
	if airing["ends_at"].IsNull() {
		return age, "", episodeNoEnd, nil
	}
	if !recordingAllowed(owner, age) {
		return age, "", episodeRestricted, nil
	}
	if jsEqual(rule["airing_policy"], ruleAiringsNew) {
		ns, reason, err := w.dvr.live.guideEvidenceForDVR(q, channel.row, tunerRowText(airing, "id"))
		return age, ns, reason, err
	}
	return age, "", "", nil
}

func (w *dvrRuleWorker) prepareEpisodeRule(ctx context.Context, id string, totals *DVRRuleEvaluation) (media.Row, episodeRuleAirings, error) {
	var rule media.Row
	airings := episodeRuleAirings{}
	err := w.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		if err := w.dvr.live.checkOwner(); err != nil {
			return err
		}
		row, err := firstRow(b, "SELECT * FROM dvr_episode_rules WHERE id=? AND enabled=1", id)
		if err != nil || row == nil {
			return err
		}
		totals.Rules++
		checked, err := w.dvr.checkEpisodeRule(&b.As(api.Profile{}).Scope, row)
		if err != nil {
			return err
		}
		act := b.As(checked.owner)
		if checked.problem != "" {
			totals.Blocked++
			return blockEpisodeRule(act, row, checked.problem)
		}
		if jsEqual(row["status"], "blocked") {
			if err := recordEpisodeRuleEvent(act, id, "resumed", "Rule conditions cleared."); err != nil {
				return err
			}
			if _, err := act.Exec("UPDATE dvr_episode_rules SET status='active',message='' WHERE id=?", id); err != nil {
				return err
			}
		}
		rule = row
		return nil
	})
	if err != nil || rule == nil {
		return rule, airings, err
	}
	err = w.kernel.BackgroundRead(ctx, func(b *api.Background) error {
		s := &b.As(api.Profile{}).Scope
		checked, err := w.dvr.checkEpisodeRule(s, rule)
		if err != nil || checked.problem != "" {
			return err
		}
		airings, err = w.collectEpisodeAirings(s, rule, checked)
		return err
	})
	return rule, airings, err
}

func (w *dvrRuleWorker) evaluateEpisode(ctx context.Context, id string, totals *DVRRuleEvaluation) error {
	rule, airings, err := w.prepareEpisodeRule(ctx, id, totals)
	if err != nil || rule == nil {
		return err
	}
	revision := tunerRowInt(rule, "revision")
	var counts DVRRuleEvaluation
	check := func(group []episodeRuleAiring) (bool, error) {
		changed, err := w.evaluateEpisodeGroup(ctx, id, revision, group, &counts)
		if changed {
			totals.Blocked += counts.Blocked
		}
		return changed, err
	}
	for _, airing := range airings.skipped {
		if changed, err := check([]episodeRuleAiring{airing}); changed || err != nil {
			return err
		}
	}
	for _, group := range airings.eligible {
		if counts.Scheduled >= 20 {
			hasClaim, err := w.hasEpisodeClaim(ctx, tunerRowText(rule, "profile_id"), group[0].episode)
			if err != nil {
				return err
			}
			if !hasClaim {
				break
			}
		}
		before := counts.Scheduled
		if changed, err := check(group); changed || err != nil {
			return err
		}
		if counts.Scheduled > before {
			w.dvr.worker.Wake()
		}
	}
	totals.Scheduled += counts.Scheduled
	totals.Duplicates += counts.Duplicates
	totals.Skipped += counts.Skipped
	return w.finishEpisodeRule(ctx, id, revision, airings, counts)
}

func (w *dvrRuleWorker) hasEpisodeClaim(ctx context.Context, profile, episode string) (bool, error) {
	var found bool
	err := w.kernel.BackgroundRead(ctx, func(b *api.Background) error {
		row, err := dvrEpisodeClaim(b, profile, episode, "", true)
		found = row != nil
		return err
	})
	return found, err
}

func (w *dvrRuleWorker) finishEpisodeRule(ctx context.Context, id string, revision int64, airings episodeRuleAirings, counts DVRRuleEvaluation) error {
	message := "No upcoming airing on the chosen channels in the next seven days has a usable reviewed link to an episode this rule covers."
	if len(airings.eligible) > 0 || counts.Skipped > 0 {
		plural := "s"
		if len(airings.eligible) == 1 {
			plural = ""
		}
		message = fmt.Sprintf("Checked upcoming airings with reviewed links to %d episode%s: %d newly scheduled, %d already covered, %d not scheduled.",
			len(airings.eligible), plural, counts.Scheduled, counts.Duplicates, counts.Skipped)
	}
	if airings.unavailable == 1 {
		message += " 1 chosen channel has no current guide and was not checked."
	} else if airings.unavailable > 1 {
		message += fmt.Sprintf(" %d chosen channels have no current guide and were not checked.", airings.unavailable)
	}
	return w.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		if err := w.dvr.live.checkOwner(); err != nil {
			return err
		}
		update, err := b.Exec(`UPDATE dvr_episode_rules SET status='active',message=?,evaluated_at=?
			WHERE id=? AND enabled=1 AND revision=? AND status<>'blocked'`, message, b.Now(), id, revision)
		if err != nil {
			return err
		}
		n, err := update.RowsAffected()
		if err != nil || n != 1 {
			return err
		}
		_, err = b.Exec(`DELETE FROM dvr_episode_rule_matches WHERE rule_id=? AND ends_at<?
			AND id NOT IN (SELECT id FROM dvr_episode_rule_matches WHERE rule_id=? ORDER BY starts_at DESC,id LIMIT 100)`,
			id, b.Now()-30*86400000, id)
		return err
	})
}

func (w *dvrRuleWorker) evaluateEpisodeGroup(ctx context.Context, id string, revision int64, group []episodeRuleAiring, counts *DVRRuleEvaluation) (bool, error) {
	scheduled := counts.Scheduled
	for i, airing := range group {
		freshCapture := counts.Scheduled > scheduled
		changed, err := w.evaluateEpisodeAiring(ctx, id, revision, airing, counts, freshCapture)
		if changed || err != nil {
			return changed, err
		}
		if !freshCapture && counts.Scheduled > scheduled {
			for _, earlier := range group[:i] {
				changed, err := w.evaluateEpisodeAiring(ctx, id, revision, earlier, counts, true)
				if changed || err != nil {
					return changed, err
				}
			}
		}
	}
	return false, nil
}

func (w *dvrRuleWorker) evaluateEpisodeAiring(ctx context.Context, id string, revision int64, airing episodeRuleAiring, counts *DVRRuleEvaluation, coveredOnly bool) (bool, error) {
	changed := false
	err := w.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		if err := w.dvr.live.checkOwner(); err != nil {
			return err
		}
		rule, err := firstRow(b, "SELECT * FROM dvr_episode_rules WHERE id=? AND revision=? AND enabled=1", id, revision)
		if err != nil || rule == nil {
			changed = true
			return err
		}
		checked, err := w.dvr.checkEpisodeRule(&b.As(api.Profile{}).Scope, rule)
		if err != nil {
			return err
		}
		act := b.As(checked.owner)
		if checked.problem != "" {
			counts.Blocked++
			changed = true
			return blockEpisodeRule(act, rule, checked.problem)
		}
		return w.applyEpisodeAiring(act, rule, checked, airing, counts, coveredOnly)
	})
	return changed, err
}

type reviewedEpisodeAiring struct {
	identity           dvrEpisodeIdentity
	channel            episodeRuleChannel
	programme          media.Row
	episode, namespace string
	age                any
}

func (w *dvrRuleWorker) applyEpisodeAiring(act *api.Writing, rule media.Row, checked episodeRuleCheck, airing episodeRuleAiring, counts *DVRRuleEvaluation, coveredOnly bool) error {
	id := tunerRowText(rule, "id")
	row, err := firstRow(act, `SELECT p.*,r.ratings FROM tv_programmes p LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id
		WHERE p.id=? AND p.channel_id=?`, airing.id, airing.channel)
	if err != nil || row == nil {
		return err
	}
	channel, found := checked.channels[airing.channel]
	if !found {
		return nil
	}
	identity, titles, reason, err := w.dvr.live.nativeEpisodeIdentity(act, channel.row, airing.id)
	if err != nil {
		return err
	}
	if reason != "" {
		if !coveredOnly && (slices.Contains(titles, tunerRowText(rule, "title_id")) || airing.link != "") {
			age, err := w.dvr.live.env.programmeAge(act, channel.floor, row)
			if err != nil {
				return err
			}
			counts.Skipped++
			return saveEpisodeRuleMatch(act, id, row, age, nil, "skipped", reason, nil)
		}
		return nil
	}
	if !jsEqual(identity.title["id"], tunerRowText(rule, "title_id")) {
		return nil
	}
	episode := tunerRowText(identity.episode, "id")
	inScope, err := episodeRuleIncludes(act, rule, episode)
	if err != nil || !inScope {
		return err
	}
	age, namespace, reason, err := w.episodeAiringEligibility(act, rule, checked.owner, channel, row)
	if err != nil {
		return err
	}
	if reason == "" && airing.link != "" && (airing.link != tunerRowText(identity.link, "id") || airing.episode != episode) {
		reason = episodeLinkChanged
	}
	if reason != "" {
		if coveredOnly {
			return nil
		}
		counts.Skipped++
		return saveEpisodeRuleMatch(act, id, row, age, episode, "skipped", reason, nil)
	}
	if airing.reason != "" {
		return nil
	}
	return w.scheduleEpisodeAiring(act, rule, checked, reviewedEpisodeAiring{identity, channel, row, episode, namespace, age}, counts, coveredOnly)
}

func (w *dvrRuleWorker) scheduleEpisodeAiring(act *api.Writing, rule media.Row, checked episodeRuleCheck, airing reviewedEpisodeAiring, counts *DVRRuleEvaluation, coveredOnly bool) error {
	id, programme := tunerRowText(rule, "id"), tunerRowText(airing.programme, "id")
	claim, err := dvrEpisodeClaim(act, act.Profile.ID, airing.episode, "", true)
	if err != nil {
		return err
	}
	if claim != nil && !coveredOnly {
		return coverEpisodeAiring(act, id, airing, claim, counts)
	}
	stopped, err := suppressedEpisodeAiring(act, id, programme)
	if err != nil {
		return err
	}
	if coveredOnly {
		if stopped == nil && claim != nil {
			return coverEpisodeAiring(act, id, airing, claim, counts)
		}
		return nil
	}
	if stopped != nil {
		message := "This rule’s recording of this airing did not complete; this airing is not retried automatically."
		if jsEqual(stopped["state"], "cancelled") {
			message = "A viewer stopped this rule’s recording of this airing; it is not rescheduled."
		}
		counts.Duplicates++
		return saveEpisodeRuleMatch(act, id, airing.programme, airing.age, airing.episode, "duplicate", message, stopped["id"].JS())
	}
	recording := newID()
	options := ruleEligibility{owner: checked.owner, channel: airing.channel.row, floor: airing.channel.floor}
	err = w.insertRuleSchedule(act, rule, options, programme, recording, airing.namespace, airing.channel.source)
	if err != nil {
		var refusal *api.Error
		if errors.As(err, &refusal) {
			return noteEpisodeScheduleFailure(act, id, airing, refusal.Message, counts)
		}
		return err
	}
	if err := writeDVREpisodeSnapshot(act, airing.identity, recording, id, airing.channel.id, airing.channel.source); err != nil {
		return err
	}
	if err := saveEpisodeRuleMatch(act, id, airing.programme, airing.age, airing.episode, "scheduled", "Scheduled.", recording); err != nil {
		return err
	}
	episode := airing.identity.episode
	if err := recordEpisodeRuleEvent(act, id, "scheduled", fmt.Sprintf("Scheduled S%d E%d at %s.",
		tunerRowInt(episode, "season"), tunerRowInt(episode, "number"), tunerRowText(airing.programme, "starts_at"))); err != nil {
		return err
	}
	counts.Scheduled++
	return nil
}

func saveEpisodeRuleMatch(w *api.Writing, rule string, row media.Row, age, episode any, state, message string, recording any) error {
	start, err := captureTime(row, "starts_at")
	if err != nil {
		return err
	}
	end := start
	if !row["ends_at"].IsNull() {
		end, err = captureTime(row, "ends_at")
		if err != nil {
			return err
		}
	}
	_, err = w.Exec(`INSERT INTO dvr_episode_rule_matches
		(id,rule_id,programme_id,channel_id,title,starts_at,ends_at,age_rating,episode_id,state,message,recording_id,updated_at)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(rule_id,programme_id) DO UPDATE SET channel_id=excluded.channel_id,
		title=excluded.title,starts_at=excluded.starts_at,ends_at=excluded.ends_at,age_rating=excluded.age_rating,
		episode_id=excluded.episode_id,state=excluded.state,message=excluded.message,
		recording_id=COALESCE(excluded.recording_id,dvr_episode_rule_matches.recording_id),updated_at=excluded.updated_at`,
		newID(), rule, row["id"].JS(), row["channel_id"].JS(), row["title"].JS(), start, end, age, episode, state, message, recording, w.Now())
	return err
}

func suppressedEpisodeAiring(q recordingQueries, rule string, programme any) (media.Row, error) {
	return firstRow(q, `SELECT r.id,r.state FROM dvr_recording_episode_identity s
		JOIN dvr_recordings r ON r.id=s.recording_id LEFT JOIN dvr_recording_guide_policy g ON g.recording_id=r.id
		WHERE s.rule_id=? AND s.programme_id=? AND r.state NOT IN ('scheduled','recording','complete')
		AND NOT (r.state='blocked' AND (COALESCE(s.refused_at,0)<>0 OR COALESCE(g.refused_at,0)<>0))
		ORDER BY r.created_at,r.id LIMIT 1`, rule, programme)
}

func coverEpisodeAiring(act *api.Writing, id string, airing reviewedEpisodeAiring, claim media.Row, counts *DVRRuleEvaluation) error {
	state, message := "duplicate", episodeAlreadyClaimed
	if jsEqual(claim["rule_id"], id) && jsEqual(claim["programme_id"], tunerRowText(airing.programme, "id")) {
		state, message = "scheduled", "Scheduled."
	} else {
		counts.Duplicates++
	}
	return saveEpisodeRuleMatch(act, id, airing.programme, airing.age, airing.episode, state, message, claim["id"].JS())
}

func noteEpisodeScheduleFailure(act *api.Writing, id string, airing reviewedEpisodeAiring, message string, counts *DVRRuleEvaluation) error {
	if strings.Contains(message, "already scheduled") {
		prior, err := firstRow(act, `SELECT id FROM dvr_recordings WHERE profile_id=? AND programme_id=?
			AND state IN ('scheduled','recording','complete') ORDER BY id LIMIT 1`, act.Profile.ID, airing.programme["id"].JS())
		if err != nil {
			return err
		}
		if prior != nil {
			counts.Duplicates++
			return saveEpisodeRuleMatch(act, id, airing.programme, airing.age, airing.episode, "duplicate",
				"Your existing recording of this airing covers it; it is not a claim on the Lantern episode.", prior["id"].JS())
		}
	}
	counts.Skipped++
	return saveEpisodeRuleMatch(act, id, airing.programme, airing.age, airing.episode, "skipped", message, nil)
}
