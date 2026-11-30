package routes

import (
	"cmp"
	"fmt"
	"net/http"
	"slices"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

type dvrForecast struct {
	id, source, channel, group string
	start, end, created        int64
	priority                   int64
	active                     bool
}

func forecastDVR(captures []dvrForecast, limit int, budget map[string]int, now int64) map[string]int64 {
	slices.SortFunc(captures, func(a, b dvrForecast) int {
		return cmp.Or(cmp.Compare(b.priority, a.priority), cmp.Compare(a.start, b.start),
			cmp.Compare(a.created, b.created), cmp.Compare(a.id, b.id))
	})
	times := []int64{now}
	started := make(map[string]int64)
	running := make(map[string]dvrForecast)
	for _, c := range captures {
		if c.active {
			running[c.id], started[c.id] = c, now
		}
		times = append(times, max(now, c.start), c.end)
	}
	slices.Sort(times)
	for _, at := range slices.Compact(times) {
		occupied := make(map[[2]string]bool)
		groups := make(map[string]int)
		for id, c := range running {
			if c.end <= at {
				delete(running, id)
				continue
			}
			slot := [2]string{c.source, c.channel}
			if !occupied[slot] {
				occupied[slot] = true
				groups[c.group]++
			}
		}
		for _, c := range captures {
			_, exists := started[c.id]
			if exists || c.start > at || c.end <= at {
				continue
			}
			slot := [2]string{c.source, c.channel}
			if !occupied[slot] {
				if len(occupied) >= limit || c.group != "" && groups[c.group] >= budget[c.group] {
					continue
				}
				occupied[slot] = true
				groups[c.group]++
			}
			running[c.id], started[c.id] = c, at
		}
	}
	return started
}

type dvrTunerVisibility struct {
	Mode  string `json:"mode"`
	State string `json:"state"`
	Lead  int64  `json:"leadSeconds"`
}

type dvrPlanResult struct {
	GeneratedAt int64                   `json:"generatedAt"`
	Tuners      int                     `json:"tuners"`
	Complete    bool                    `json:"complete"`
	Reason      jsjson.Optional[string] `json:"reason"`
	TunerGroups jsjson.Optional[bool]   `json:"tunerGroups"`
	Policy      dvrTunerVisibility      `json:"tunerPolicy"`
	Items       []dvrPlanItem           `json:"items"`
}

type dvrPlanItem struct {
	ID           string `json:"id"`
	CaptureStart *int64 `json:"captureStartsAt"`
	State        string `json:"state"`
	Title        string `json:"title"`
	Channel      string `json:"channelName"`
	Start        int64  `json:"startsAt"`
	End          int64  `json:"endsAt"`
	Priority     int64  `json:"priority"`
	Restricted   bool   `json:"restricted"`
	CanEdit      bool   `json:"canEdit"`
}

func (d *DVRCapture) plan(r *api.Request) (api.Response, error) {
	var out dvrPlanResult
	err := r.Read(func(s *api.Scope) error {
		var err error
		out, err = d.forecast(s)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(out), nil
}

func (d *DVRCapture) forecast(s *api.Scope) (dvrPlanResult, error) {
	l := d.live
	now, policy := s.Now(), l.viewers.policy
	out := dvrPlanResult{GeneratedAt: now, Tuners: policy.Limit, Complete: true, Items: []dvrPlanItem{},
		Policy: dvrTunerVisibility{Mode: "share", State: "off", Lead: 120}}
	hasPolicy, err := firstRow(s, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='dvr_tuner_policy'")
	if err != nil {
		return out, err
	}
	if hasPolicy != nil {
		row, err := firstRow(s, "SELECT state,lead_seconds FROM dvr_tuner_policy WHERE id=1")
		if err != nil {
			return out, err
		}
		if jsEqual(row["state"], "paused") {
			out.Policy.State = "paused"
		}
		if lead, ok := row["lead_seconds"].JS().(float64); ok && lead >= 0 && lead <= 300 && lead == float64(int64(lead)) {
			out.Policy.Lead = int64(lead)
		}
	}
	if s.Profile.AccountID == "demo-household" {
		return out, nil
	}
	rows, err := scanRows(s, `SELECT r.*,c.name channel_name FROM dvr_recordings r JOIN profiles p ON p.id=r.profile_id
		JOIN tv_channels c ON c.id=r.channel_id WHERE r.state IN ('scheduled','recording') AND r.ends_at>? ORDER BY r.starts_at,r.id LIMIT 2001`, now)
	if err != nil {
		return out, err
	}
	if len(rows) > 2000 {
		out.Complete, out.Reason = false, jsjson.Some("overflow")
		return out, nil
	}
	if l.viewers.policyErr != nil {
		out.Complete, out.Reason = false, jsjson.Some("tuner-groups-invalid")
		return out, nil
	}
	catalogue := l.catalog.currentCatalog()
	hasGroups := len(policy.Groups) > 0
	if hasGroups {
		out.TunerGroups = jsjson.Some(true)
	}
	budget := make(map[string]int, len(policy.Groups))
	for _, group := range policy.Groups {
		budget[group.ID] = group.Limit
	}
	list := make([]dvrForecast, len(rows))
	for i, row := range rows {
		c := dvrForecast{id: api.JSString(row["id"].JS()), source: api.JSString(row["source_key"].JS()),
			channel: api.JSString(row["channel_id"].JS()), start: int64(api.Number(row["starts_at"].JS())),
			end: int64(api.Number(row["ends_at"].JS())), created: int64(api.Number(row["created_at"].JS())),
			priority: int64(api.Number(row["priority"].JS())), active: jsEqual(row["state"], "recording") && api.Number(row["lease_until"].JS()) > float64(now)}
		if hasGroups {
			item := catalogue.channels[c.channel]
			if item.URL == nil || l.recordingBinding(item, l.providerSource(item, catalogue.revision)) != c.source {
				out.Complete, out.Reason = false, jsjson.Some("source-unresolved")
				return out, nil
			}
			c.group = policy.Group(item.URL).ID
		}
		list[i] = c
	}
	forecasts := forecastDVR(slices.Clone(list), policy.Limit, budget, now)
	for i, row := range rows {
		canManage, err := canManageRecording(s, s.Profile, row)
		if err != nil {
			return out, err
		}
		if !canManage {
			continue
		}
		detail, err := d.forecastItem(s, row, list[i], forecasts, now)
		if err != nil {
			return out, err
		}
		out.Items = append(out.Items, detail)
	}
	return out, nil
}

func (d *DVRCapture) forecastItem(s *api.Scope, row media.Row, c dvrForecast, forecasts map[string]int64, now int64) (dvrPlanItem, error) {
	age, err := d.live.env.classification(s, row)
	restricted := !recordingAllowed(s.Profile, age)
	item := dvrPlanItem{ID: c.id, Title: api.JSString(row["title"].JS()), Channel: api.JSString(row["channel_name"].JS()),
		Start: c.start, End: c.end, Priority: c.priority, Restricted: restricted, CanEdit: !restricted && jsEqual(row["state"], "scheduled")}
	if restricted {
		item.Title = restrictedRecording
	}
	start, scheduled := forecasts[c.id]
	if scheduled {
		item.CaptureStart = &start
	}
	switch {
	case c.active:
		item.State = "capturing"
	case !scheduled:
		item.State = "conflict"
	case start > max(now, c.start):
		item.State = "delayed"
	default:
		item.State = "ready"
	}
	return item, err
}

func (d *DVRCapture) priority(r *api.Request) (api.Response, error) {
	if err := r.RateLimit("dvr-priority:"+r.Device, 30); err != nil {
		return api.Response{}, err
	}
	input, err := shaped(r, true, []api.Field{
		{Name: "priority", Check: api.Integer(0, 100)},
		{Name: "expectedPriority", Check: api.Integer(0, 100)},
	})
	if err != nil {
		return api.Response{}, err
	}
	id := r.Param("recording")
	priority, expected := api.Number(input.value("priority")), api.Number(input.value("expectedPriority"))
	d.worker.serial.Lock()
	defer d.worker.serial.Unlock()
	err = r.Write(func(w *api.Writing) error {
		if err := captureWriteActor(r, w); err != nil {
			return err
		}
		row, err := recordingRow(w, id)
		if err != nil {
			return err
		}
		manage, err := canManageRecording(w, w.Profile, row)
		if err != nil {
			return err
		}
		if !manage || w.Profile.AccountID == "demo-household" {
			return api.Fail(404, messageRecordingGone)
		}
		age, err := d.live.env.classification(w, row)
		if err != nil {
			return err
		}
		if !recordingAllowed(w.Profile, age) {
			return api.Fail(403, "This recording is unavailable for this profile.")
		}
		if !jsEqual(row["state"], "scheduled") || api.Number(row["ends_at"].JS()) <= float64(w.Now()) {
			return api.Fail(409, "Priority can only change before capture starts. Active recordings keep their tuner.")
		}
		current := api.Number(row["priority"].JS())
		if current != expected {
			return api.Fail(409, "Recording priority changed. Reload the schedule before saving.")
		}
		if current == priority {
			return nil
		}
		_, err = w.Exec("UPDATE dvr_recordings SET priority=?,retry_at=0,updated_at=? WHERE id=?", priority, w.Now(), id)
		if err != nil {
			return err
		}
		return dvrEvent(w, id, "priority", fmt.Sprintf("Priority changed from %.0f to %.0f. Active captures are retained.", current, priority))
	})
	if err != nil {
		return api.Response{}, err
	}
	response, err := d.response(r, id, http.StatusOK)
	d.worker.Wake()
	return response, err
}
