package routes

import (
	"fmt"
	"net/http"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/media"
)

var ruleBefore = api.Field{Name: "paddingBeforeSeconds", Check: api.Integer(0, 1800), Optional: true}
var ruleAfter = api.Field{Name: "paddingAfterSeconds", Check: api.Integer(0, 3600), Optional: true}
var rulePriority = api.Field{Name: "priority", Check: api.Integer(0, 100), Optional: true}
var ruleAirings = api.Field{Name: "airingPolicy", Check: api.OneOf(ruleAiringsAll, ruleAiringsNew), Optional: true}
var ruleTitle = api.Field{Name: "title", Check: api.Text(api.Trim, api.Length(1, 200)), Optional: true}
var ruleRevision = api.Field{Name: "expectedRevision", Check: api.Integer(1, 1<<53-1), Optional: true}
var ruleCancel = api.Field{Name: "cancelScheduled", Check: api.Boolean(), Optional: true}

func normalRuleTitle(title string) string {
	folded := jsunicode.ToLower(jsunicode.NFKC(title))
	return strings.Join(strings.FieldsFunc(folded, func(r rune) bool { return jsstring.Trim(string(r)) == "" }), " ")
}

func checkedRuleTitle(raw string) (string, string, error) {
	title := jsstring.Trim(raw)
	key := normalRuleTitle(title)
	if key == "" || len(jsstring.Units(title)) > 200 {
		return "", "", api.Fail(400, "Use a programme title from 1 to 200 characters.")
	}
	return jsstring.WellFormed(title), jsstring.WellFormed(key), nil
}

func ruleOwner(s *api.Scope, id string) (api.Profile, error) {
	p, found, err := s.LiveProfile(id)
	if err != nil {
		return p, err
	}
	if !found {
		return p, api.Fail(403, "The rule owner is unavailable.")
	}
	if !p.CanRecord {
		return p, api.Fail(403, "Recording is disabled for the rule owner or household.")
	}
	return p, nil
}

func (d *DVRCapture) recordingRules(r *api.Request) (api.Response, error) {
	method := r.HTTP.Method
	if method != http.MethodGet {
		if err := r.RateLimit("dvr-rules:"+r.Device, 30); err != nil {
			return api.Response{}, err
		}
	}
	path := strings.Split(r.Param("rulePath"), "/")
	if len(path) <= 2 {
		id, action := path[0], ""
		if len(path) == 2 {
			action = path[1]
		}
		switch {
		case id == "" && method == http.MethodGet:
			return d.listRecordingRules(r)
		case id == "" && method == http.MethodPost:
			return d.createRecordingRule(r)
		case action == "" && method == http.MethodGet:
			return d.ruleDetails(r, id, false)
		case action == "" && method == http.MethodPost:
			return d.editRecordingRule(r, id)
		case action == "evaluate" && method == http.MethodPost:
			if _, err := shaped(r, true, nil); err != nil {
				return api.Response{}, err
			}
			return d.ruleDetails(r, id, true)
		case action == "delete" && method == http.MethodPost:
			return d.deleteRecordingRule(r, id)
		}
	}
	return api.Response{}, api.Fail(404, "Unknown recording rule endpoint.")
}

func (d *DVRCapture) refreshRuleSource(r *api.Request) error {
	if !d.live.env.recordsConfig {
		return api.Fail(409, media.MessageArchiveUnconfigured)
	}
	if err := d.live.checkOwner(); err != nil {
		return err
	}
	if d.live.catalog.publishesGuide {
		return d.live.catalog.refresh(r.Context(), false, r.Write)
	}
	return nil
}

func (d *DVRCapture) ruleChannel(s *api.Scope, id string) (media.Row, any, string, error) {
	row, floor, err := d.schedulingChannel(s, id)
	if err != nil {
		return nil, nil, "", err
	}
	binding, err := d.currentRuleBinding(s, id)
	if err == nil && binding == "" {
		err = api.Fail(409, "Refresh the IPTV source before scheduling this channel.")
	}
	return row, floor, binding, err
}

func sameRuleTitle(w *api.Writing, owner, channel, key, except string) (bool, error) {
	row, err := firstRow(w, "SELECT id FROM dvr_rules WHERE profile_id=? AND channel_id=? AND title_key=? AND id<>?", owner, channel, key, except)
	return row != nil, err
}

func valueOr(input fields, field string, fallback any) any {
	if input.present(field) {
		return input.value(field)
	}
	return fallback
}

func (d *DVRCapture) createRecordingRule(r *api.Request) (api.Response, error) {
	input, err := shaped(r, true, []api.Field{
		{Name: "channelId", Check: api.Text(api.Length(1, 100))},
		{Name: "programmeId", Check: api.Text(api.Length(1, 150)), Optional: true},
		ruleTitle, ruleBefore, ruleAfter, rulePriority, ruleAirings,
	})
	if err != nil {
		return api.Response{}, err
	}
	if input.present("programmeId") == input.present("title") {
		return api.Response{}, api.Fail(400, api.MessageInvalidFields)
	}
	if !d.live.env.recordsConfig {
		return api.Response{}, api.Fail(409, media.MessageArchiveUnconfigured)
	}
	err = r.Read(func(s *api.Scope) error {
		owner, err := ruleOwner(s, s.Profile.ID)
		if err == nil && owner.AgeLimit != nil && input.present("title") {
			err = api.Fail(403, "Profiles with content limits create rules from a permitted guide programme.")
		}
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if err := d.refreshRuleSource(r); err != nil {
		return api.Response{}, err
	}
	id, channel := newID(), input.text("channelId")
	err = r.Write(func(w *api.Writing) error {
		owner, err := ruleOwner(&w.Scope, w.Profile.ID)
		if err != nil {
			return err
		}
		act := w.As(owner)
		row, floor, binding, err := d.ruleChannel(&act.Scope, channel)
		if err != nil {
			return err
		}
		guide, err := d.live.env.tvGuideState(act, row, d.live.catalog.selection.binding(channel))
		if err != nil {
			return err
		}
		if guide.status != "matched" {
			return api.Fail(409, "This channel needs a current, matched guide before a programme rule can be created.")
		}
		title, key, err := d.ruleTitleForCreate(act, input, channel, floor)
		if err != nil {
			return err
		}
		count, err := ownedDVRRules(act, owner.ID)
		if err != nil {
			return err
		}
		if count >= 25 {
			return api.Fail(409, "This profile already has 25 recording rules. Delete one first.")
		}
		duplicate, err := sameRuleTitle(act, owner.ID, channel, key, "")
		if err != nil {
			return err
		}
		if duplicate {
			return api.Fail(409, "You already have a rule for this title on this channel.")
		}
		before, after := valueOr(input, "paddingBeforeSeconds", 0), valueOr(input, "paddingAfterSeconds", 0)
		priority, policy := valueOr(input, "priority", float64(50)).(float64), valueOr(input, "airingPolicy", ruleAiringsAll).(string)
		if _, err := act.Exec(`INSERT INTO dvr_rules (id,profile_id,channel_id,title,title_key,source_key,padding_before,
			padding_after,priority,airing_policy,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
			id, owner.ID, channel, title, key, binding, before, after, priority, policy, act.Now(), act.Now()); err != nil {
			return err
		}
		return recordRuleEvent(act, id, "created", fmt.Sprintf("Rule created for exact title matches on this channel with priority %d. Airings: %s.", int(priority), rulePolicyLabel(policy)))
	})
	if err != nil {
		return api.Response{}, err
	}
	return d.finishRuleChange(r, id, http.StatusCreated, true)
}

func (d *DVRCapture) ruleTitleForCreate(w *api.Writing, input fields, channel string, floor any) (string, string, error) {
	if input.present("title") {
		if w.Profile.AgeLimit != nil {
			return "", "", api.Fail(403, "Profiles with content limits create rules from a permitted guide programme.")
		}
		return checkedRuleTitle(input.text("title"))
	}
	row, err := firstRow(w, `SELECT p.*,r.ratings FROM tv_programmes p LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id
		WHERE p.id=? AND p.channel_id=?`, input.text("programmeId"), channel)
	if err != nil {
		return "", "", err
	}
	if row == nil {
		return "", "", api.Fail(409, "Refresh the current guide before creating this rule.")
	}
	age, err := d.live.env.programmeAge(w, floor, row)
	if err != nil {
		return "", "", err
	}
	if !recordingAllowed(w.Profile, age) {
		return "", "", api.Fail(403, "This programme is unavailable for this profile.")
	}
	return checkedRuleTitle(tunerRowText(row, "title"))
}

func ownedDVRRules(q recordingQueries, profile string) (int, error) {
	var count int
	if err := q.QueryRow("SELECT count(*) FROM dvr_rules WHERE profile_id=?", profile).Scan(&count); err != nil {
		return 0, err
	}
	table, err := firstRow(q, "SELECT 1 FROM sqlite_master WHERE name='dvr_episode_rules' AND type='table'")
	if err != nil || table == nil {
		return count, err
	}
	var native int
	err = q.QueryRow("SELECT count(*) FROM dvr_episode_rules WHERE profile_id=?", profile).Scan(&native)
	return count + native, err
}

func (d *DVRCapture) finishRuleChange(r *api.Request, id string, status int, evaluate bool) (api.Response, error) {
	if evaluate {
		if _, err := d.DispatchRule(r.Context(), id); err != nil {
			return api.Response{}, err
		}
	}
	d.rules.Wake()
	return d.recordingRuleDetails(r, id, status)
}

func checkRuleRevision(rule media.Row, input fields) error {
	if input.present("expectedRevision") && input.value("expectedRevision") != rule["revision"].JS() {
		return api.Fail(409, "This rule changed. Reload it and try again.")
	}
	return nil
}

func (d *DVRCapture) editRecordingRule(r *api.Request, id string) (api.Response, error) {
	input, err := shaped(r, true, []api.Field{
		ruleTitle, ruleBefore, ruleAfter, rulePriority, ruleAirings,
		{Name: "enabled", Check: api.Boolean(), Optional: true}, ruleCancel, ruleRevision,
	})
	if err != nil {
		return api.Response{}, err
	}
	var rev any
	var validated ruleEdit
	err = r.Read(func(s *api.Scope) error {
		rule, err := visibleRecordingRule(s, id)
		if err != nil {
			return err
		}
		rev = rule["revision"].JS()
		validated, err = d.ruleEdit(s, rule, input)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if validated.enabling {
		if err := d.refreshRuleSource(r); err != nil {
			return api.Response{}, err
		}
	}
	var enabled bool
	err = r.Write(func(w *api.Writing) error {
		row, err := visibleRecordingRule(&w.Scope, id)
		if err != nil {
			return err
		}
		if row["revision"].JS() != rev {
			return api.Fail(409, "This rule changed. Reload it and try again.")
		}
		edit, err := d.ruleEdit(&w.Scope, row, input)
		if err != nil {
			return err
		}
		enabled, err = d.applyRuleEdit(w, row, input, edit)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return d.finishRuleChange(r, id, 200, enabled)
}

type ruleEdit struct {
	content, enabling, disabling bool
}

func (d *DVRCapture) ruleEdit(s *api.Scope, row media.Row, input fields) (ruleEdit, error) {
	edit := ruleEdit{
		content:   input.present("title") || input.present("paddingBeforeSeconds") || input.present("paddingAfterSeconds"),
		enabling:  input.flag("enabled"),
		disabling: input.present("enabled") && !input.flag("enabled"),
	}
	if input.flag("cancelScheduled") && !edit.disabling {
		return edit, api.Fail(400, "Stopping scheduled recordings applies when disabling a rule.")
	}
	if !edit.content && !input.present("priority") && !input.present("airingPolicy") && !input.present("enabled") {
		return edit, api.Fail(400, "Choose a rule change.")
	}
	if err := checkRuleRevision(row, input); err != nil {
		return edit, err
	}
	restricted, err := d.ruleRestricted(s, row)
	if err != nil {
		return edit, err
	}
	canEdit := !restricted && s.Profile.AgeLimit == nil
	switch {
	case edit.content && !canEdit:
		return edit, api.Fail(403, "Only an unrestricted owner or manager can change this rule’s title or padding.")
	case input.present("airingPolicy") && !canEdit:
		return edit, api.Fail(403, "Only an unrestricted owner or manager can change which airings this rule records.")
	case input.present("priority") && restricted:
		return edit, api.Fail(403, "Only an unrestricted owner or manager can change this rule’s priority.")
	default:
		return edit, nil
	}
}

func (d *DVRCapture) applyRuleEdit(w *api.Writing, row media.Row, input fields, edit ruleEdit) (bool, error) {
	id, ownerID, channelID := tunerRowText(row, "id"), tunerRowText(row, "profile_id"), tunerRowText(row, "channel_id")
	source := tunerRowText(row, "source_key")
	status, message := tunerRowText(row, "status"), tunerRowText(row, "message")
	if edit.enabling {
		owner, err := ruleOwner(&w.Scope, ownerID)
		if err != nil {
			return false, err
		}
		_, _, source, err = d.ruleChannel(w.Scope.As(owner), channelID)
		if err != nil {
			return false, err
		}
		status, message = "active", ""
	} else if edit.disabling {
		message = "Disabled. Existing recordings, captures and history are kept."
	}
	title, key := tunerRowText(row, "title"), tunerRowText(row, "title_key")
	if input.present("title") {
		var err error
		title, key, err = checkedRuleTitle(input.text("title"))
		if err != nil {
			return false, err
		}
		duplicate, err := sameRuleTitle(w, ownerID, channelID, key, id)
		if err != nil {
			return false, err
		}
		if duplicate {
			return false, api.Fail(409, "This profile already has a rule for this title on this channel.")
		}
	}
	priorEnabled := row["enabled"].Truthy()
	enabled := valueOr(input, "enabled", priorEnabled).(bool)
	priorPriority := row["priority"].JS()
	if priorPriority == nil {
		priorPriority = float64(50)
	}
	priority := valueOr(input, "priority", priorPriority)
	priorPolicy := rulePolicy(row)
	policy := valueOr(input, "airingPolicy", priorPolicy).(string)
	before := valueOr(input, "paddingBeforeSeconds", row["padding_before"].JS())
	after := valueOr(input, "paddingAfterSeconds", row["padding_after"].JS())
	if before == nil || after == nil || api.Number(before) < 0 || api.Number(before) > 1800 || api.Number(after) < 0 || api.Number(after) > 3600 {
		return false, api.Fail(400, "Padding must be up to 30 minutes before and 60 minutes after a programme.")
	}
	_, err := w.Exec(`UPDATE dvr_rules SET title=?,title_key=?,padding_before=?,padding_after=?,priority=?,airing_policy=?,enabled=?,
		status=?,message=?,source_key=?,revision=revision+1,updated_at=? WHERE id=?`,
		title, key, before, after, priority, policy, enabled, status, message, source, w.Now(), id)
	if err != nil {
		return false, err
	}
	if enabled != priorEnabled {
		kind, detail := "disabled", "Rule disabled. Existing recordings and history are kept."
		if enabled {
			kind, detail = "enabled", "Rule enabled and bound to the current channel source."
		}
		if err := recordRuleEvent(w, id, kind, detail); err != nil {
			return false, err
		}
	}
	if edit.content {
		if err := recordRuleEvent(w, id, "edited", "Title or padding changed. Existing schedules keep their original window."); err != nil {
			return false, err
		}
	}
	if policy != priorPolicy {
		if err := recordRuleEvent(w, id, "airing-policy", "Airings changed to "+rulePolicyLabel(policy)+" for programmes scheduled from now on. Existing schedules keep the policy they were created with."); err != nil {
			return false, err
		}
	}
	if priority != priorPriority {
		detail := fmt.Sprintf("Priority changed from %v to %v for recordings scheduled from now on. Existing recordings keep their own priority.", priorPriority, priority)
		if err := recordRuleEvent(w, id, "priority", detail); err != nil {
			return false, err
		}
	}
	if edit.disabling && input.flag("cancelScheduled") {
		stopped, err := stopUnstartedRuleRecordings(w, id, "dvr_rule_matches")
		if err != nil {
			return false, err
		}
		plural := "s were"
		if stopped == 1 {
			plural = " was"
		}
		detail := fmt.Sprintf("Disabled. %d unstarted recording%s stopped; captures and history are kept.", stopped, plural)
		if _, err := w.Exec("UPDATE dvr_rules SET message=? WHERE id=?", detail, id); err != nil {
			return false, err
		}
		return false, recordRuleEvent(w, id, "stopped", fmt.Sprintf("Stopped %d unstarted rule recording(s).", stopped))
	}
	return enabled, nil
}

func stopUnstartedRuleRecordings(w *api.Writing, id, matches string) (int, error) {
	rows, err := scanRows(w, `SELECT r.*,m.id match_id FROM `+matches+` m JOIN dvr_recordings r ON r.id=m.recording_id
		WHERE m.rule_id=? AND m.state='scheduled' AND r.state='scheduled' AND r.lease_owner IS NULL AND r.starts_at>?
		ORDER BY r.starts_at,r.id LIMIT 50`, id, w.Now())
	if err != nil {
		return 0, err
	}
	stopped := 0
	for _, row := range rows {
		ok, err := stopRuleRecording(w, row)
		if err != nil {
			return stopped, err
		}
		if !ok {
			continue
		}
		if _, err := w.Exec(`UPDATE `+matches+` SET state='skipped',message='Stopped when the rule was disabled or deleted.',
			updated_at=? WHERE id=?`, w.Now(), row["match_id"].JS()); err != nil {
			return stopped, err
		}
		stopped++
	}
	return stopped, nil
}

func (d *DVRCapture) deleteRecordingRule(r *api.Request, id string) (api.Response, error) {
	input, err := shaped(r, true, []api.Field{ruleCancel, ruleRevision})
	if err != nil {
		return api.Response{}, err
	}
	result := struct {
		OK      bool `json:"ok"`
		Stopped int  `json:"stopped"`
	}{OK: true}
	err = r.Write(func(w *api.Writing) error {
		row, err := visibleRecordingRule(&w.Scope, id)
		if err != nil {
			return err
		}
		if err := checkRuleRevision(row, input); err != nil {
			return err
		}
		if input.flag("cancelScheduled") {
			result.Stopped, err = stopUnstartedRuleRecordings(w, id, "dvr_rule_matches")
			if err != nil {
				return err
			}
		}
		_, err = w.Exec("DELETE FROM dvr_rules WHERE id=?", id)
		return err
	})
	if err == nil {
		d.rules.Wake()
	}
	return api.JSON(result), err
}
