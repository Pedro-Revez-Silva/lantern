package routes

import (
	"context"
	"errors"
	"fmt"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

const (
	ruleSourceChanged   = "The channel source changed or is unavailable. Review the rule and enable it again to use the current source."
	ruleAiringsAll      = "all-airings"
	ruleAiringsNew      = "guide-new-only"
	ruleCoverMessage    = "An existing recording already covers this broadcast."
	dvrGuideUnknown     = "The guide does not label this airing as new."
	dvrGuideRepeat      = "The guide labels this airing as a repeat."
	dvrGuideConflicting = "The guide’s new and repeat labels for this airing conflict."
	dvrGuideSource      = "This airing’s guide labels are not from the channel’s current guide source."
	dvrGuideMissing     = "The guide no longer lists this airing."
	dvrGuideUnavailable = "The channel guide is unavailable, so this airing’s guide labels cannot be checked."
)

type DVRRuleEvaluation struct {
	Rules      int
	Scheduled  int
	Duplicates int
	Skipped    int
	Blocked    int
}

type dvrRuleWorker struct {
	dvr     *DVRCapture
	kernel  *api.Kernel
	slot    chan struct{}
	wake    chan struct{}
	episode bool
}

func newDVRRuleWorker(dvr *DVRCapture, k *api.Kernel) *dvrRuleWorker {
	return &dvrRuleWorker{dvr: dvr, kernel: k, slot: make(chan struct{}, 1), wake: make(chan struct{}, 1)}
}

func (w *dvrRuleWorker) Wake() {
	select {
	case w.wake <- struct{}{}:
	default:
	}
}

func (w *dvrRuleWorker) Run(ctx context.Context) {
	ticker := time.NewTicker(5 * time.Minute)
	defer ticker.Stop()
	w.Wake()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		case <-w.wake:
		}
		_, _ = w.Dispatch(ctx, "")
	}
}

func (d *DVRCapture) DispatchRule(ctx context.Context, rule string) (DVRRuleEvaluation, error) {
	if d.rules == nil {
		return DVRRuleEvaluation{}, errors.New("DVR rules have not started")
	}
	return d.rules.Dispatch(ctx, rule)
}

func (w *dvrRuleWorker) table() string {
	if w.episode {
		return "dvr_episode_rules"
	}
	return "dvr_rules"
}

func (w *dvrRuleWorker) Dispatch(ctx context.Context, target string) (DVRRuleEvaluation, error) {
	var result DVRRuleEvaluation
	select {
	case w.slot <- struct{}{}:
		defer func() { <-w.slot }()
	case <-ctx.Done():
		return result, ctx.Err()
	}
	l := w.dvr.live
	if err := l.checkOwner(); err != nil {
		return result, err
	}
	var rows []media.Row
	err := w.kernel.BackgroundRead(ctx, func(b *api.Background) error {
		var err error
		rows, err = scanRows(b, "SELECT id FROM "+w.table()+" WHERE enabled=1 AND (?='' OR id=?) ORDER BY evaluated_at,id LIMIT 100", target, target)
		return err
	})
	if err != nil || len(rows) == 0 {
		return result, err
	}
	if l.env.recordsConfig && l.catalog.publishesGuide {
		err = l.catalog.refresh(ctx, false, func(work func(*api.Writing) error) error {
			return w.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
				if err := l.checkOwner(); err != nil {
					return err
				}
				return work(b.As(api.Profile{}))
			})
		})
		if err != nil {
			return result, err
		}
	}
	for _, item := range rows {
		id := tunerRowText(item, "id")
		if !l.env.recordsConfig {
			err = w.note(ctx, id, "Recording storage is not configured.")
		} else {
			if w.episode {
				err = w.evaluateEpisode(ctx, id, &result)
			} else {
				err = w.evaluate(ctx, id, &result)
			}
			if err != nil && ctx.Err() == nil {
				err = w.note(ctx, id, ruleFailure(err, "The rule could not be evaluated."))
			}
		}
		if err != nil {
			return result, err
		}
	}
	return result, nil
}

func ruleFailure(err error, fallback string) string {
	var refusal *api.Error
	if errors.As(err, &refusal) {
		return refusal.Message
	}
	return fallback
}

func (w *dvrRuleWorker) note(ctx context.Context, id, message string) error {
	return w.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		if err := w.dvr.live.checkOwner(); err != nil {
			return err
		}
		_, err := b.Exec("UPDATE "+w.table()+" SET message=?,evaluated_at=? WHERE id=? AND enabled=1", message, b.Now(), id)
		return err
	})
}

type ruleEligibility struct {
	owner   api.Profile
	channel media.Row
	floor   any
	problem string
}

func (d *DVRCapture) ruleEligibility(s *api.Scope, rule media.Row) (ruleEligibility, error) {
	out := ruleEligibility{}
	owner, found, err := s.LiveProfile(tunerRowText(rule, "profile_id"))
	switch {
	case err != nil:
		return out, err
	case !found:
		out.problem = "The rule owner is unavailable."
	case !owner.CanRecord:
		out.problem = "Recording is disabled for the rule owner or household."
	case rulePolicy(rule) != ruleAiringsAll && rulePolicy(rule) != ruleAiringsNew:
		out.problem = "This rule’s airing policy is not supported here. Edit the rule and choose its airings."
	}
	if out.problem != "" {
		return out, nil
	}
	out.owner = owner
	channelID := tunerRowText(rule, "channel_id")
	out.channel, err = firstRow(s, "SELECT * FROM tv_channels WHERE id=? AND present=1", channelID)
	if err != nil {
		return out, err
	}
	if out.channel == nil || out.channel["sample"].Truthy() || d.live.env.tv.Playlist == "" {
		out.problem = "The rule’s channel is no longer available."
		return out, nil
	}
	out.floor, err = d.live.env.classificationAge(out.channel)
	if err != nil {
		return out, err
	}
	if !recordingAllowed(owner, out.floor) {
		out.problem = "The rule’s channel is unavailable under the owner’s content limits."
		return out, nil
	}
	binding, err := d.currentRuleBinding(s, channelID)
	if err != nil {
		return out, err
	}
	if binding == "" || !jsEqual(rule["source_key"], binding) {
		out.problem = ruleSourceChanged
	}
	return out, nil
}

func (d *DVRCapture) currentRuleBinding(q recordingQueries, channel string) (string, error) {
	l := d.live
	catalogue := l.catalog.currentCatalog()
	item := catalogue.channels[channel]
	revision, err := liveCatalogRevision(q)
	if err != nil || item.URL == nil || catalogue.revision != revision {
		return "", err
	}
	source := l.providerSource(item)
	if err := l.verifyRecordingProgramme(q, source); err != nil {
		var refusal *api.Error
		if errors.As(err, &refusal) {
			return "", nil
		}
		return "", err
	}
	return l.recordingBinding(item, source), nil
}

func rulePolicy(rule media.Row) string {
	if rule["airing_policy"].IsNull() {
		return ruleAiringsAll
	}
	return tunerRowText(rule, "airing_policy")
}

func displayRulePolicy(rule media.Row) string {
	if rulePolicy(rule) == ruleAiringsNew {
		return ruleAiringsNew
	}
	return ruleAiringsAll
}

func rulePolicyLabel(policy string) string {
	if policy == ruleAiringsNew {
		return "only guide-labelled new broadcasts"
	}
	return "all matching airings"
}

func recordRuleEvent(w tunerPolicyWriting, id, kind, message string) error {
	if _, err := w.Exec("INSERT INTO dvr_rule_events VALUES (?,?,?,?,?)", newID(), id, kind, message, w.Now()); err != nil {
		return err
	}
	_, err := w.Exec(`DELETE FROM dvr_rule_events WHERE rule_id=? AND id NOT IN
		(SELECT id FROM dvr_rule_events WHERE rule_id=? ORDER BY at DESC,rowid DESC LIMIT 50)`, id, id)
	return err
}

func blockRecordingRule(w *api.Writing, rule media.Row, reason string) error {
	id := tunerRowText(rule, "id")
	if !jsEqual(rule["status"], "blocked") || !jsEqual(rule["message"], reason) {
		if err := recordRuleEvent(w, id, "blocked", reason); err != nil {
			return err
		}
	}
	_, err := w.Exec("UPDATE dvr_rules SET status='blocked',message=?,evaluated_at=? WHERE id=?", reason, w.Now(), id)
	return err
}

func reconcileRecordingRule(w *api.Writing, rule media.Row) error {
	matches, err := scanRows(w, "SELECT * FROM dvr_rule_matches WHERE rule_id=? AND state='pending' ORDER BY id", rule["id"].JS())
	if err != nil {
		return err
	}
	for _, match := range matches {
		r, err := firstRow(w, `SELECT id FROM dvr_recordings WHERE profile_id=? AND channel_id=? AND programme_id=? AND created_at>=?
			AND state IN ('scheduled','recording','complete','partial') ORDER BY created_at DESC,id LIMIT 1`,
			rule["profile_id"].JS(), rule["channel_id"].JS(), match["programme_id"].JS(), tunerRowInt(match, "updated_at")-1000)
		if err != nil {
			return err
		}
		state, message := "skipped", "An interrupted evaluation will be retried."
		if r != nil {
			state, message = "scheduled", "Linked the recording scheduled before an interruption."
		}
		_, err = w.Exec(`UPDATE dvr_rule_matches SET state=?,message=?,recording_id=COALESCE(?,recording_id),
			claim=NULL,updated_at=? WHERE id=?`, state, message, r["id"].JS(), w.Now(), match["id"].JS())
		if err != nil {
			return err
		}
	}
	return nil
}

func (w *dvrRuleWorker) prepare(ctx context.Context, id string, totals *DVRRuleEvaluation) (media.Row, []string, error) {
	var rule media.Row
	var candidates []string
	err := w.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		if err := w.dvr.live.checkOwner(); err != nil {
			return err
		}
		current, err := firstRow(b, "SELECT * FROM dvr_rules WHERE id=? AND enabled=1", id)
		if err != nil || current == nil {
			return err
		}
		totals.Rules++
		eligibility, err := w.dvr.ruleEligibility(&b.As(api.Profile{}).Scope, current)
		if err != nil {
			return err
		}
		act := b.As(eligibility.owner)
		if eligibility.problem != "" {
			totals.Blocked++
			return blockRecordingRule(act, current, eligibility.problem)
		}
		channel := tunerRowText(current, "channel_id")
		guide, err := w.dvr.live.env.tvGuideState(act, eligibility.channel, w.dvr.live.catalog.selection.binding(channel))
		if err != nil {
			return err
		}
		if guide.status != "matched" {
			_, err := act.Exec("UPDATE dvr_rules SET status='active',message=?,evaluated_at=? WHERE id=?",
				"The channel guide is unavailable, so no programmes were checked. Existing schedules are kept.", act.Now(), id)
			return err
		}
		if jsEqual(current["status"], "blocked") {
			if err := recordRuleEvent(act, id, "resumed", "Rule conditions cleared."); err != nil {
				return err
			}
			if _, err := act.Exec("UPDATE dvr_rules SET status='active',message='' WHERE id=?", id); err != nil {
				return err
			}
		}
		if err := reconcileRecordingRule(act, current); err != nil {
			return err
		}
		rule = current
		return nil
	})
	if err != nil || rule == nil {
		return rule, nil, err
	}
	err = w.kernel.BackgroundRead(ctx, func(b *api.Background) error {
		now := b.Now()
		start, err := jsdate.ISOString(float64(now))
		if err != nil {
			return err
		}
		end, err := jsdate.ISOString(float64(now + 7*86400000 - 60000))
		if err != nil {
			return err
		}
		rows, err := scanRows(b, `SELECT id,title FROM tv_programmes WHERE channel_id=? AND starts_at>? AND starts_at<?
			ORDER BY starts_at,id LIMIT 5000`, rule["channel_id"].JS(), start, end)
		if err != nil {
			return err
		}
		for _, row := range rows {
			if normalRuleTitle(tunerRowText(row, "title")) == tunerRowText(rule, "title_key") {
				candidates = append(candidates, tunerRowText(row, "id"))
				if len(candidates) >= 20 {
					break
				}
			}
		}
		return nil
	})
	return rule, candidates, err
}

func (w *dvrRuleWorker) evaluate(ctx context.Context, id string, totals *DVRRuleEvaluation) error {
	rule, candidates, err := w.prepare(ctx, id, totals)
	if err != nil || rule == nil {
		return err
	}
	revision := tunerRowInt(rule, "revision")
	var counts DVRRuleEvaluation
	for _, programme := range candidates {
		state, err := w.evaluateCandidate(ctx, id, revision, programme)
		if err != nil {
			return err
		}
		switch state {
		case "scheduled":
			counts.Scheduled++
			w.dvr.worker.Wake()
		case "duplicate":
			counts.Duplicates++
		case "skipped":
			counts.Skipped++
		case "blocked":
			totals.Blocked++
			return nil
		case "changed":
			return nil
		}
	}
	totals.Scheduled += counts.Scheduled
	totals.Duplicates += counts.Duplicates
	totals.Skipped += counts.Skipped
	return w.finish(ctx, id, revision, len(candidates), counts)
}

func (w *dvrRuleWorker) finish(ctx context.Context, id string, revision int64, candidates int, counts DVRRuleEvaluation) error {
	message := "No upcoming programme on this channel has this exact title in the next seven days."
	if candidates > 0 {
		match := "matches"
		if candidates == 1 {
			match = "match"
		}
		message = fmt.Sprintf("Checked %d upcoming exact title %s: %d newly scheduled, %d already covered, %d not scheduled.",
			candidates, match, counts.Scheduled, counts.Duplicates, counts.Skipped)
	}
	return w.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		if err := w.dvr.live.checkOwner(); err != nil {
			return err
		}
		result, err := b.Exec(`UPDATE dvr_rules SET status='active',message=?,evaluated_at=?
			WHERE id=? AND enabled=1 AND revision=? AND status<>'blocked'`, message, b.Now(), id, revision)
		if err != nil {
			return err
		}
		changed, err := result.RowsAffected()
		if err != nil || changed != 1 {
			return err
		}
		_, err = b.Exec(`DELETE FROM dvr_rule_matches WHERE rule_id=? AND ends_at<? AND state<>'pending'
			AND id NOT IN (SELECT id FROM dvr_rule_matches WHERE rule_id=? ORDER BY starts_at DESC,id LIMIT 100)`,
			id, b.Now()-30*86400000, id)
		return err
	})
}

func (w *dvrRuleWorker) evaluateCandidate(ctx context.Context, id string, revision int64, programme string) (string, error) {
	var state string
	err := w.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		if err := w.dvr.live.checkOwner(); err != nil {
			return err
		}
		rule, err := firstRow(b, "SELECT * FROM dvr_rules WHERE id=? AND enabled=1 AND revision=?", id, revision)
		if err != nil || rule == nil {
			state = "changed"
			return err
		}
		eligible, err := w.dvr.ruleEligibility(&b.As(api.Profile{}).Scope, rule)
		if err != nil {
			return err
		}
		act := b.As(eligible.owner)
		if eligible.problem != "" {
			state = "blocked"
			return blockRecordingRule(act, rule, eligible.problem)
		}
		channel := tunerRowText(rule, "channel_id")
		guide, err := w.dvr.live.env.tvGuideState(act, eligible.channel, w.dvr.live.catalog.selection.binding(channel))
		if err != nil || guide.status != "matched" {
			state = "changed"
			return err
		}
		row, err := firstRow(act, `SELECT p.*,r.ratings FROM tv_programmes p LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id
			WHERE p.id=? AND p.channel_id=?`, programme, channel)
		if err != nil || row == nil || normalRuleTitle(tunerRowText(row, "title")) != tunerRowText(rule, "title_key") {
			return err
		}
		state, err = w.applyCandidate(act, rule, eligible, row)
		return err
	})
	return state, err
}

func (w *dvrRuleWorker) applyCandidate(act *api.Writing, rule media.Row, eligible ruleEligibility, programme media.Row) (string, error) {
	ruleID, programmeID := tunerRowText(rule, "id"), tunerRowText(programme, "id")
	prior, err := firstRow(act, `SELECT m.*,EXISTS(SELECT 1 FROM dvr_recording_guide_policy g JOIN dvr_recordings r ON r.id=g.recording_id
		WHERE g.recording_id=m.recording_id AND g.refused_at IS NOT NULL AND r.state='blocked') refused
		FROM dvr_rule_matches m WHERE m.rule_id=? AND m.programme_id=?`, ruleID, programmeID)
	if err != nil {
		return "", err
	}
	refused := jsEqual(prior["state"], "scheduled") && prior["refused"].Truthy()
	if prior != nil && !jsEqual(prior["state"], "skipped") && !refused {
		return "", nil
	}
	age, err := w.dvr.live.env.programmeAge(act, eligible.floor, programme)
	if err != nil {
		return "", err
	}
	start, err := captureTime(programme, "starts_at")
	if err != nil {
		return "", err
	}
	end := start
	if !programme["ends_at"].IsNull() {
		end, err = captureTime(programme, "ends_at")
		if err != nil {
			return "", err
		}
	}
	set := func(state, message string, recording any) (string, error) {
		return state, saveRuleMatch(act, rule, programme, start, end, age, state, message, recording)
	}
	if programme["ends_at"].IsNull() {
		return set("skipped", "The guide has no end time for this programme.", nil)
	}
	if !recordingAllowed(act.Profile, age) {
		return set("skipped", "Unavailable under the owner’s content limits, or its classification is unknown.", nil)
	}
	var namespace string
	if rulePolicy(rule) == ruleAiringsNew {
		var reason string
		namespace, reason, err = w.dvr.live.guideEvidenceForDVR(act, eligible.channel, programmeID)
		if err != nil {
			return "", err
		}
		if reason != "" {
			return set("skipped", reason, nil)
		}
	}
	cover, moved, err := coveringRuleRecordings(act, rule, programmeID, start, end)
	if err != nil {
		return "", err
	}
	if cover != nil {
		message := ruleCoverMessage
		if jsEqual(cover["state"], "cancelled") {
			message = "A viewer stopped this rule’s recording of this broadcast; it is not rescheduled."
		}
		return set("duplicate", message, cover["id"].JS())
	}
	recording := newID()
	err = w.insertRuleSchedule(act, rule, eligible, programmeID, recording, namespace, tunerRowText(rule, "source_key"))
	if err != nil {
		var refusal *api.Error
		if errors.As(err, &refusal) {
			if refusal.Message == "You already scheduled this programme." {
				r, err := firstRow(act, `SELECT id FROM dvr_recordings WHERE profile_id=? AND programme_id=?
					AND state IN ('scheduled','recording','complete') ORDER BY id LIMIT 1`, act.Profile.ID, programmeID)
				if err != nil {
					return "", err
				}
				if r != nil {
					return set("duplicate", ruleCoverMessage, r["id"].JS())
				}
			}
			return set("skipped", refusal.Message, nil)
		}
		return "", err
	}
	if _, err := set("scheduled", "Scheduled.", recording); err != nil {
		return "", err
	}
	at, err := jsdate.ISOString(start)
	if err != nil {
		return "", err
	}
	if err := recordRuleEvent(act, ruleID, "scheduled", "Scheduled a matching programme at "+at+"."); err != nil {
		return "", err
	}
	for _, old := range moved {
		stopped, err := stopRuleRecording(act, old)
		if err != nil {
			return "", err
		}
		if !stopped {
			continue
		}
		if _, err := act.Exec(`UPDATE dvr_rule_matches SET state='superseded',
			message='The guide moved this broadcast; the corrected entry was scheduled instead.',updated_at=? WHERE id=?`,
			act.Now(), old["match_id"].JS()); err != nil {
			return "", err
		}
		if err := recordRuleEvent(act, ruleID, "superseded", "Replaced an unstarted schedule after a guide correction."); err != nil {
			return "", err
		}
	}
	return "scheduled", nil
}

func (w *dvrRuleWorker) insertRuleSchedule(act *api.Writing, rule media.Row, eligible ruleEligibility, programme, recording, namespace, source string) error {
	priority := rule["priority"].JS()
	options := jsjson.NewObject()
	options.Set("programmeId", programme)
	options.Set("paddingBeforeSeconds", rule["padding_before"].JS())
	options.Set("paddingAfterSeconds", rule["padding_after"].JS())
	options.Set("priority", priority)
	if err := w.dvr.insertSchedule(act, recording, source, fields{options}, eligible.channel, eligible.floor); err != nil {
		return err
	}
	if namespace == "" {
		return nil
	}
	_, err := act.Exec(`INSERT INTO dvr_recording_guide_policy (recording_id,rule_id,policy,programme_id,namespace,created_at)
		VALUES (?,?,'guide-new-only',?,?,?)`, recording, rule["id"].JS(), programme, namespace, act.Now())
	return err
}

func saveRuleMatch(w *api.Writing, rule, programme media.Row, start, end float64, age any, state, message string, recording any) error {
	_, err := w.Exec(`INSERT INTO dvr_rule_matches (id,rule_id,programme_id,title,starts_at,ends_at,age_rating,state,message,recording_id,claim,revision,created_at,updated_at)
		VALUES (?,?,?,?,?,?,?,?,?,?,NULL,?,?,?) ON CONFLICT(rule_id,programme_id) DO UPDATE SET title=excluded.title,
		starts_at=excluded.starts_at,ends_at=excluded.ends_at,age_rating=excluded.age_rating,state=excluded.state,
		message=excluded.message,recording_id=COALESCE(excluded.recording_id,dvr_rule_matches.recording_id),
		claim=NULL,revision=excluded.revision,updated_at=excluded.updated_at`,
		newID(), rule["id"].JS(), programme["id"].JS(), programme["title"].JS(), start, end, age, state, message, recording,
		rule["revision"].JS(), w.Now(), w.Now())
	return err
}

func coveringRuleRecordings(w *api.Writing, rule media.Row, programme string, start, end float64) (media.Row, []media.Row, error) {
	rows, err := scanRows(w, `SELECT r.*,m.id match_id,EXISTS(SELECT 1 FROM tv_programmes p WHERE p.id=r.programme_id) still_listed
		FROM dvr_recordings r LEFT JOIN dvr_rule_matches m ON m.recording_id=r.id AND m.rule_id=? AND m.state='scheduled'
		WHERE r.profile_id=? AND r.channel_id=? AND r.starts_at<? AND r.ends_at>?
		AND (r.state IN ('scheduled','recording','complete','partial') OR m.id IS NOT NULL)
		ORDER BY r.starts_at,r.id,m.id LIMIT 20`, rule["id"].JS(), rule["profile_id"].JS(), rule["channel_id"].JS(),
		end+1800*1000, start-3600*1000)
	if err != nil {
		return nil, nil, err
	}
	var cover media.Row
	var moved []media.Row
	for _, row := range rows {
		same := jsEqual(row["programme_id"], programme)
		from, until := api.Number(row["starts_at"].JS()), api.Number(row["ends_at"].JS())
		withoutBefore := api.Number(api.AddNumber(row["starts_at"].JS(), api.Number(row["padding_before"].JS())*1000))
		withoutAfter := until - api.Number(row["padding_after"].JS())*1000
		if !same && !(withoutBefore < end && start < withoutAfter) {
			continue
		}
		if row["match_id"].Truthy() && mayStopRuleRecording(row, w.Now()) && row["programme_id"].Truthy() &&
			!same && !row["still_listed"].Truthy() {
			moved = append(moved, row)
		} else if cover == nil && (same || jsEqual(row["state"], "cancelled") || from <= start && until >= end) {
			cover = row
		}
	}
	return cover, moved, nil
}

func mayStopRuleRecording(row media.Row, now int64) bool {
	return jsEqual(row["state"], "scheduled") && row["lease_owner"].IsNull() && api.Number(row["starts_at"].JS()) > float64(now)
}

func stopRuleRecording(w *api.Writing, row media.Row) (bool, error) {
	managed, err := canManageRecording(w, w.Profile, row)
	if err != nil || !managed || !mayStopRuleRecording(row, w.Now()) {
		return false, err
	}
	id := tunerRowText(row, "id")
	if _, err := w.Exec("UPDATE dvr_recordings SET state='cancelled',message='Stopped by a viewer. Captured media is retained.',updated_at=? WHERE id=?", w.Now(), id); err != nil {
		return false, err
	}
	return true, dvrEvent(w, id, "stop", "Recording stopped; existing media is preserved.")
}
