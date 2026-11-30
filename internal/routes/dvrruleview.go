package routes

import (
	"net/http"

	"lantern/internal/api"
	"lantern/internal/media"
)

const ruleUnavailable = "Recording rule unavailable."

type recordingRuleMatch struct {
	ID             any  `json:"id"`
	Programme      any  `json:"programmeId"`
	Title          any  `json:"title"`
	Start          any  `json:"startsAt"`
	End            any  `json:"endsAt"`
	State          any  `json:"state"`
	Message        any  `json:"message"`
	Recording      any  `json:"recordingId"`
	RecordingState any  `json:"recordingState"`
	Restricted     bool `json:"restricted"`
	Updated        any  `json:"updatedAt"`
}

type recordingRuleView struct {
	ID          any                  `json:"id"`
	Title       any                  `json:"title"`
	Channel     any                  `json:"channelId"`
	ChannelName any                  `json:"channelName"`
	Owner       any                  `json:"ownerId"`
	OwnerName   any                  `json:"ownerName"`
	Own         bool                 `json:"own"`
	CanManage   bool                 `json:"canManage"`
	CanEdit     bool                 `json:"canEdit"`
	CanPriority bool                 `json:"canPrioritize"`
	Restricted  bool                 `json:"restricted"`
	Enabled     bool                 `json:"enabled"`
	Status      any                  `json:"status"`
	Message     any                  `json:"message"`
	Before      any                  `json:"paddingBeforeSeconds"`
	After       any                  `json:"paddingAfterSeconds"`
	Priority    any                  `json:"priority"`
	Policy      string               `json:"airingPolicy"`
	Revision    any                  `json:"revision"`
	Created     any                  `json:"createdAt"`
	Updated     any                  `json:"updatedAt"`
	Evaluated   any                  `json:"evaluatedAt"`
	Scheduled   int                  `json:"scheduledCount"`
	Matches     []recordingRuleMatch `json:"matches"`
	Events      []recordingEvent     `json:"events"`
}

type recordingRuleList struct {
	Configured bool                `json:"configured"`
	Items      []recordingRuleView `json:"items"`
	More       bool                `json:"more"`
	Limit      int                 `json:"limit"`
}

func canManageRecordingRule(s *api.Scope, rule media.Row) (bool, error) {
	p := s.Profile
	if p.AccountID == api.DemoHousehold {
		return false, nil
	}
	if jsEqual(rule["profile_id"], p.ID) {
		return true, nil
	}
	if !p.IsManager {
		return false, nil
	}
	account, err := firstRow(s, "SELECT is_admin FROM accounts WHERE id=? AND disabled=0", p.AccountID)
	if err != nil || account == nil {
		return false, err
	}
	if account["is_admin"].Truthy() {
		return true, nil
	}
	owner, err := firstRow(s, "SELECT account_id FROM profiles WHERE id=?", rule["profile_id"].JS())
	return jsEqual(owner["account_id"], p.AccountID), err
}

func visibleRecordingRule(s *api.Scope, id string) (media.Row, error) {
	rule, err := firstRow(s, "SELECT * FROM dvr_rules WHERE id=?", id)
	if err != nil {
		return nil, err
	}
	manage, err := canManageRecordingRule(s, rule)
	if rule == nil || !manage {
		if err == nil {
			err = api.Fail(404, ruleUnavailable)
		}
		return nil, err
	}
	return rule, err
}

func (d *DVRCapture) ruleRestricted(s *api.Scope, rule media.Row) (bool, error) {
	if jsEqual(rule["profile_id"], s.Profile.ID) || s.Profile.AgeLimit == nil {
		return false, nil
	}
	ages, err := firstRow(s, "SELECT MAX(age_rating) age,SUM(age_rating IS NULL) unknown FROM dvr_rule_matches WHERE rule_id=?", rule["id"].JS())
	if err != nil {
		return false, err
	}
	if ages["unknown"].Truthy() {
		return true, nil
	}
	row, err := firstRow(s, "SELECT * FROM tv_channels WHERE id=?", rule["channel_id"].JS())
	if err != nil || row == nil {
		return true, err
	}
	floor, err := d.live.env.classificationAge(row)
	if err != nil || floor == nil {
		return true, err
	}
	return !recordingAllowed(s.Profile, max(api.Number(floor), api.Number(ages["age"].JS()))), nil
}

func recordingRuleMatchView(s *api.Scope, m media.Row) (recordingRuleMatch, error) {
	var state any
	if m["recording_id"].Truthy() {
		r, err := firstRow(s, "SELECT state FROM dvr_recordings WHERE id=?", m["recording_id"].JS())
		if err != nil {
			return recordingRuleMatch{}, err
		}
		state = r["state"].JS()
	}
	match := recordingRuleMatch{ID: m["id"].JS(), Programme: m["programme_id"].JS(), Title: m["title"].JS(),
		Start: m["starts_at"].JS(), End: m["ends_at"].JS(), State: m["state"].JS(), Message: m["message"].JS(),
		Recording: m["recording_id"].JS(), RecordingState: state, Updated: m["updated_at"].JS()}
	if !recordingAllowed(s.Profile, m["age_rating"].JS()) {
		match.Restricted, match.Programme, match.Title = true, nil, "Restricted programme"
		switch match.Message {
		case dvrGuideUnknown, dvrGuideRepeat, dvrGuideConflicting, dvrGuideSource, dvrGuideMissing, dvrGuideUnavailable:
			match.Message = "Not scheduled."
		}
	}
	return match, nil
}

func (d *DVRCapture) recordingRuleView(s *api.Scope, rule media.Row, limit int) (recordingRuleView, error) {
	id := rule["id"].JS()
	restricted, err := d.ruleRestricted(s, rule)
	if err != nil {
		return recordingRuleView{}, err
	}
	channel, err := firstRow(s, "SELECT name FROM tv_channels WHERE id=?", rule["channel_id"].JS())
	if err != nil {
		return recordingRuleView{}, err
	}
	owner, err := firstRow(s, "SELECT name FROM profiles WHERE id=?", rule["profile_id"].JS())
	if err != nil {
		return recordingRuleView{}, err
	}
	manage, err := canManageRecordingRule(s, rule)
	if err != nil {
		return recordingRuleView{}, err
	}
	result := recordingRuleView{
		ID: id, Channel: rule["channel_id"].JS(), Owner: rule["profile_id"].JS(), Title: rule["title"].JS(),
		ChannelName: "Unavailable channel", OwnerName: "Unavailable profile", Own: jsEqual(rule["profile_id"], s.Profile.ID),
		CanManage: manage, Restricted: restricted, CanEdit: manage && !restricted && s.Profile.AgeLimit == nil, CanPriority: manage && !restricted,
		Enabled: rule["enabled"].Truthy(), Status: rule["status"].JS(), Message: rule["message"].JS(),
		Before: rule["padding_before"].JS(), After: rule["padding_after"].JS(), Priority: rule["priority"].JS(),
		Policy: displayRulePolicy(rule), Revision: rule["revision"].JS(), Created: rule["created_at"].JS(), Updated: rule["updated_at"].JS(),
		Matches: []recordingRuleMatch{}, Events: []recordingEvent{},
	}
	if result.Priority == nil {
		result.Priority = 50
	}
	if title := channel["name"].JS(); title != nil {
		result.ChannelName = title
	}
	if name := owner["name"].JS(); name != nil {
		result.OwnerName = name
	}
	if result.Restricted {
		result.Title = "Restricted rule"
	}
	if !result.Enabled {
		result.Status = "disabled"
	}
	if rule["evaluated_at"].Truthy() {
		result.Evaluated = rule["evaluated_at"].JS()
	}
	if !restricted && limit > 0 {
		rows, err := scanRows(s, `SELECT * FROM dvr_rule_matches WHERE rule_id=? ORDER BY (ends_at<=?),
			CASE WHEN ends_at>? THEN starts_at ELSE -starts_at END,id LIMIT ?`, id, s.Now(), s.Now(), limit)
		if err != nil {
			return result, err
		}
		for _, row := range rows {
			view, err := recordingRuleMatchView(s, row)
			if err != nil {
				return result, err
			}
			result.Matches = append(result.Matches, view)
		}
	}
	err = s.QueryRow(`SELECT COUNT(*) FROM dvr_rule_matches m JOIN dvr_recordings r ON r.id=m.recording_id
		WHERE m.rule_id=? AND m.state='scheduled' AND r.state IN ('scheduled','recording')`, id).Scan(&result.Scheduled)
	if err != nil {
		return result, err
	}
	events, err := scanRows(s, "SELECT kind,message,at FROM dvr_rule_events WHERE rule_id=? ORDER BY at DESC,rowid DESC LIMIT 10", id)
	if err != nil {
		return result, err
	}
	for _, event := range events {
		result.Events = append(result.Events, recordingEvent{Kind: event["kind"].JS(), Message: event["message"].JS(), At: event["at"].JS()})
	}
	return result, nil
}

func (d *DVRCapture) listRecordingRules(r *api.Request) (api.Response, error) {
	result := recordingRuleList{Items: []recordingRuleView{}, Limit: 25}
	err := r.Read(func(s *api.Scope) error {
		if s.Profile.AccountID == api.DemoHousehold {
			return nil
		}
		result.Configured = d.live.env.recordsConfig
		account, err := firstRow(s, "SELECT is_admin FROM accounts WHERE id=? AND disabled=0", s.Profile.AccountID)
		if err != nil {
			return err
		}
		values := r.SearchValues("own")
		own := len(values) > 0 && values[len(values)-1] == "true"
		rows, err := scanRows(s, `SELECT r.* FROM dvr_rules r JOIN profiles owner ON owner.id=r.profile_id
			WHERE r.profile_id=? OR (?=0 AND (?=1 OR (?=1 AND owner.account_id=?)))
			ORDER BY (r.profile_id=?) DESC,r.created_at DESC,r.id LIMIT 101`,
			s.Profile.ID, own, s.Profile.IsManager && account["is_admin"].Truthy(), s.Profile.IsManager, s.Profile.AccountID, s.Profile.ID)
		if err != nil {
			return err
		}
		result.More = len(rows) > 100
		for _, rule := range rows[:min(100, len(rows))] {
			managed, err := canManageRecordingRule(s, rule)
			if err != nil {
				return err
			}
			if managed {
				view, err := d.recordingRuleView(s, rule, 5)
				if err != nil {
					return err
				}
				result.Items = append(result.Items, view)
			}
		}
		return nil
	})
	return api.JSON(result), err
}

func (d *DVRCapture) recordingRuleDetails(r *api.Request, id string, status int) (api.Response, error) {
	var result recordingRuleView
	err := r.Read(func(s *api.Scope) error {
		rule, err := visibleRecordingRule(s, id)
		if err != nil {
			return err
		}
		result, err = d.recordingRuleView(s, rule, 50)
		return err
	})
	return api.Response{Status: status, Body: result}, err
}

func (d *DVRCapture) ruleDetails(r *api.Request, id string, evaluate bool) (api.Response, error) {
	if evaluate {
		var enabled bool
		err := r.Read(func(s *api.Scope) error {
			rule, err := visibleRecordingRule(s, id)
			enabled = rule["enabled"].Truthy()
			return err
		})
		if err != nil {
			return api.Response{}, err
		}
		if !enabled {
			return api.Response{}, api.Fail(409, "Enable this rule before checking the guide.")
		}
		if _, err := d.DispatchRule(r.Context(), id); err != nil {
			return api.Response{}, err
		}
		d.rules.Wake()
	}
	return d.recordingRuleDetails(r, id, http.StatusOK)
}
