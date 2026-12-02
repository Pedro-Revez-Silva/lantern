package routes

import (
	"cmp"
	"fmt"
	"math"
	"net/http"
	"slices"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

type dvrForecast struct {
	id, source, channel, group string
	start, end, created        float64
	priority                   float64
	active                     bool
}

func compareDVRNumber(a, b float64) int {
	switch {
	case a < b:
		return -1
	case a > b:
		return 1
	default:
		return 0
	}
}

func forecastDVR(captures []dvrForecast, limit int, budget map[string]int, now float64) map[string]float64 {
	captures = slices.DeleteFunc(slices.Clone(captures), func(c dvrForecast) bool { return !(c.end > now) })
	slices.SortStableFunc(captures, func(a, b dvrForecast) int {
		return cmp.Or(compareDVRNumber(b.priority, a.priority), compareDVRNumber(a.start, b.start),
			compareDVRNumber(a.created, b.created), cmp.Compare(a.id, b.id))
	})
	times := []float64{now}
	started := make(map[string]float64)
	running := make(map[string]dvrForecast)
	for _, c := range captures {
		if c.active {
			running[c.id], started[c.id] = c, now
		}
		if !math.IsNaN(c.start) {
			times = append(times, max(now, c.start))
		}
		times = append(times, c.end)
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
				if len(occupied) >= limit || budget != nil && c.group != "" && groups[c.group] >= budget[c.group] {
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

type dvrPlanForecast struct {
	ID           string   `json:"id"`
	CaptureStart *float64 `json:"captureStartsAt"`
	State        string   `json:"state"`
}

type dvrPlanItem struct {
	*dvrPlanForecast
	Title      string `json:"title"`
	Channel    string `json:"channelName"`
	Start      any    `json:"startsAt"`
	End        any    `json:"endsAt"`
	Priority   any    `json:"priority"`
	Restricted bool   `json:"restricted"`
	CanEdit    bool   `json:"canEdit"`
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
	p, err := readDVRTunerPolicy(s)
	if err != nil {
		return out, err
	}
	out.Policy = p.visibility()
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
			channel: api.JSString(row["channel_id"].JS()), start: api.Number(row["starts_at"].JS()),
			end: api.Number(row["ends_at"].JS()), created: api.Number(row["created_at"].JS()),
			priority: api.Number(row["priority"].JS()), active: jsEqual(row["state"], "recording") && api.Number(row["lease_until"].JS()) > float64(now)}
		if hasGroups {
			item := catalogue.channels[c.channel]
			if item.URL == nil || l.recordingBinding(item, l.providerSource(item)) != c.source {
				out.Complete, out.Reason = false, jsjson.Some("source-unresolved")
				return out, nil
			}
			c.group = policy.Group(item.URL).ID
		}
		list[i] = c
	}
	forecasts := forecastDVR(list, policy.Limit, budget, float64(now))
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

func (d *DVRCapture) forecastItem(s *api.Scope, row media.Row, c dvrForecast, forecasts map[string]float64, now int64) (dvrPlanItem, error) {
	age, err := d.live.env.classification(s, row)
	restricted := !recordingAllowed(s.Profile, age)
	item := dvrPlanItem{Title: api.JSString(row["title"].JS()), Channel: api.JSString(row["channel_name"].JS()),
		Start: row["starts_at"].JS(), End: row["ends_at"].JS(), Priority: row["priority"].JS(),
		Restricted: restricted, CanEdit: !restricted && jsEqual(row["state"], "scheduled")}
	if restricted {
		item.Title = restrictedRecording
	}
	if !(c.end > float64(now)) {
		return item, err
	}
	item.dvrPlanForecast = &dvrPlanForecast{ID: c.id}
	start, scheduled := forecasts[c.id]
	if scheduled {
		item.CaptureStart = &start
	}
	switch {
	case c.active:
		item.State = "capturing"
	case !scheduled:
		item.State = "conflict"
	case start > max(float64(now), c.start):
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
