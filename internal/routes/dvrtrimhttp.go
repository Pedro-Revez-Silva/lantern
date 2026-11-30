package routes

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

const trimActive = "state IN ('queued','running','retry')"

func (d *DVRCapture) recordingEdits(r *api.Request) (api.Response, error) {
	method := r.HTTP.Method
	id, action, _ := strings.Cut(r.Param("trimPath"), "/")
	if method != http.MethodGet {
		limit := 10
		if strings.HasSuffix(r.HTTP.URL.Path, "/preview") {
			limit = 20
		}
		if err := r.RateLimit("recording-edits:"+r.Device, limit); err != nil {
			return api.Response{}, err
		}
	}
	if strings.Contains(action, "/") {
		return api.Response{}, api.Fail(404, "Unknown trim endpoint.")
	}
	switch {
	case id == "" && method == http.MethodGet:
		recording, _ := r.SearchParam("recording")
		if !tunerPreviewID.MatchString(recording) {
			return api.Response{}, api.Fail(400, "Choose a recording.")
		}
		return d.trimStatus(r, recording)
	case method == http.MethodPost && (id == "" || id == "preview" && action == ""):
		return d.trim.review(r, id == "")
	case tunerPreviewID.MatchString(id) && action == "" && method == http.MethodGet:
		return d.trimJobResponse(r, id, 200, false)
	case tunerPreviewID.MatchString(id) && (action == "cancel" || action == "retry") && method == http.MethodPost:
		if _, err := shaped(r, true, nil); err != nil {
			return api.Response{}, err
		}
		if err := d.changeTrimJob(r, id, action); err != nil {
			return api.Response{}, err
		}
		return d.trimJobResponse(r, id, 200, true)
	default:
		return api.Response{}, api.Fail(404, "Unknown trim endpoint.")
	}
}

func (d *DVRCapture) trimVisibility(s *api.Scope, source media.Row) (bool, bool, error) {
	manage, err := canManageRecording(s, s.Profile, source)
	if err != nil {
		return false, false, err
	}
	age, err := d.live.env.classification(s, source)
	return recordingAllowed(s.Profile, age), manage, err
}

func trimJobView(s *api.Scope, row, source media.Row, permitted, manage bool) (*jsjson.Object, error) {
	own := jsEqual(row["requester_id"], s.Profile.ID)
	state := tunerRowText(row, "state")
	sourceTitle, copyTitle := any("Restricted recording"), any("Restricted recording")
	if permitted {
		sourceTitle, copyTitle = source["title"].JS(), row["copy_title"].JS()
	}
	profile, err := firstRow(s, "SELECT name FROM profiles WHERE id=?", row["requester_id"].JS())
	if err != nil {
		return nil, err
	}
	name := any("Unavailable profile")
	if profile != nil {
		name = profile["name"].JS()
	}
	out := jsjson.NewObject()
	for key, value := range map[string]any{
		"id": row["id"].JS(), "sourceId": row["source_id"].JS(), "sourceTitle": sourceTitle,
		"copyId": row["copy_id"].JS(), "copyTitle": copyTitle, "state": state, "phase": row["phase"].JS(),
		"progress": row["progress"].JS(), "message": row["message"].JS(), "start": row["start_time"].JS(),
		"end": row["end_time"].JS(), "duration": api.Number(row["end_time"].JS()) - api.Number(row["start_time"].JS()),
		"frames": row["frames"].JS(), "attempts": row["attempts"].JS(), "requestedBy": name, "own": own,
		"createdAt": row["created_at"].JS(), "updatedAt": row["updated_at"].JS(),
		"canCancel": (manage || own) && slices.Contains([]string{"queued", "running", "retry"}, state),
		"canRetry":  (manage || own) && permitted && state == "failed" && row["retryable"].Truthy(),
	} {
		out.Set(key, value)
	}
	return out, nil
}

func (d *DVRCapture) visibleTrimJob(s *api.Scope, id string) (media.Row, media.Row, bool, bool, error) {
	job, err := firstRow(s, "SELECT * FROM dvr_edit_jobs WHERE id=?", id)
	if err != nil {
		return nil, nil, false, false, err
	}
	if job == nil || s.Profile.AccountID == api.DemoHousehold {
		return nil, nil, false, false, api.Fail(404, "Trim unavailable.")
	}
	source, err := firstRow(s, "SELECT * FROM dvr_recordings WHERE id=?", job["source_id"].JS())
	if err != nil {
		return nil, nil, false, false, err
	}
	if source == nil {
		return nil, nil, false, false, api.Fail(404, "Trim unavailable.")
	}
	permitted, manage, err := d.trimVisibility(s, source)
	if err == nil && !manage && (!permitted || !jsEqual(job["requester_id"], s.Profile.ID)) {
		err = api.Fail(404, "Trim unavailable.")
	}
	return job, source, permitted, manage, err
}

func (d *DVRCapture) trimJobResponse(r *api.Request, id string, status int, fresh bool) (api.Response, error) {
	var out *jsjson.Object
	read := r.Read
	if fresh {
		read = r.ReadLive
	}
	err := read(func(s *api.Scope) error {
		job, source, permitted, manage, err := d.visibleTrimJob(s, id)
		if err != nil {
			return err
		}
		out, err = trimJobView(s, job, source, permitted, manage)
		return err
	})
	response := api.JSON(out)
	response.Status = status
	return response, err
}

type trimProvenance struct {
	Source    any  `json:"sourceId"`
	Title     any  `json:"sourceTitle"`
	Start     any  `json:"start"`
	End       any  `json:"end"`
	Available bool `json:"sourceAvailable"`
}

func (d *DVRCapture) trimStatus(r *api.Request, id string) (api.Response, error) {
	out := jsjson.NewObject()
	err := r.Read(func(s *api.Scope) error {
		if s.Profile.AccountID == api.DemoHousehold {
			return api.Fail(404, "Recording unavailable.")
		}
		row, err := recordingRow(s, id)
		if err != nil {
			return err
		}
		permitted, manage, err := d.trimVisibility(s, row)
		if err != nil {
			return err
		}
		if !permitted && !manage {
			return api.Fail(404, "Recording unavailable.")
		}
		link, err := firstRow(s, "SELECT * FROM dvr_edit_links WHERE recording_id=?", id)
		if err != nil {
			return err
		}
		var derived any
		if link != nil {
			source, err := firstRow(s, "SELECT * FROM dvr_recordings WHERE id=?", link["source_id"].JS())
			if err != nil {
				return err
			}
			var title any
			visible := false
			if source != nil {
				visible, _, err = d.trimVisibility(s, source)
				if err != nil {
					return err
				}
				if visible {
					title = source["title"].JS()
				}
			}
			derived = trimProvenance{link["source_id"].JS(), title, link["start_time"].JS(), link["end_time"].JS(), visible}
		}
		_, err = d.trimSource(s, row, false)
		reason := ""
		if err != nil {
			var problem *api.Error
			if !errors.As(err, &problem) {
				return err
			}
			reason = problem.Message
		}
		rows, err := scanRows(s, "SELECT * FROM dvr_edit_jobs WHERE source_id=? ORDER BY created_at DESC,id DESC LIMIT 20", id)
		if err != nil {
			return err
		}
		jobs := make([]*jsjson.Object, 0, len(rows))
		for _, job := range rows {
			if manage || (permitted && jsEqual(job["requester_id"], s.Profile.ID)) {
				view, err := trimJobView(s, job, row, permitted, manage)
				if err != nil {
					return err
				}
				jobs = append(jobs, view)
			}
		}
		out.Set("recordingId", id)
		out.Set("derivedFrom", derived)
		out.Set("canTrim", reason == "")
		out.Set("reason", reason)
		out.Set("jobs", jobs)
		return nil
	})
	return api.JSON(out), err
}

func trimCapacity(q recordingQueries, requester any) error {
	var own, total int
	err := q.QueryRow("SELECT count(CASE WHEN requester_id=? THEN 1 END),count(*) FROM dvr_edit_jobs WHERE "+trimActive, requester).Scan(&own, &total)
	if err != nil {
		return err
	}
	if own >= 3 {
		return api.Fail(429, "This profile already has three trims waiting or in progress.")
	}
	if total >= 20 {
		return api.Fail(429, "The server is busy with other trims. Try again later.")
	}
	return nil
}

func (d *DVRCapture) changeTrimJob(r *api.Request, id, action string) error {
	err := r.Write(func(w *api.Writing) error {
		job, source, permitted, _, err := d.visibleTrimJob(&w.Scope, id)
		if err != nil {
			return err
		}
		state := tunerRowText(job, "state")
		if action == "cancel" {
			if !slices.Contains([]string{"queued", "running", "retry"}, state) {
				return api.Fail(409, "This trim has already finished.")
			}
			_, err := w.Exec("UPDATE dvr_edit_jobs SET state='cancelled',phase='done',lease_owner=NULL,lease_until=0,retryable=1,message='Cancelled. No copy was saved and the original is unchanged.',updated_at=? WHERE id=?", w.Now(), id)
			return err
		}
		if !permitted || state != "failed" || !job["retryable"].Truthy() {
			return api.Fail(409, "This trim cannot be retried. Review a new trim instead.")
		}
		current, err := d.trimSource(&w.Scope, source, true)
		if err != nil {
			return err
		}
		if current.revision != tunerRowText(job, "source_revision") {
			return api.Fail(409, "The original recording changed. Review a new trim instead.")
		}
		if err := trimCapacity(w, job["requester_id"].JS()); err != nil {
			return err
		}
		_, err = w.Exec("UPDATE dvr_edit_jobs SET state='queued',phase='waiting',progress=0,attempts=0,next_at=0,message='Retry requested. The original is unchanged.',updated_at=? WHERE id=?", w.Now(), id)
		return err
	})
	if err == nil {
		if action == "cancel" {
			d.trim.interrupt(id)
		} else {
			d.trim.signal()
		}
	}
	return err
}

func trimTimeInput(value any) (any, bool) {
	n, ok := value.(float64)
	return n, ok && n >= 0 && n <= 28800
}

func (t *dvrTrim) review(r *api.Request, confirm bool) (api.Response, error) {
	spec := []api.Field{{Name: "recordingId", Check: api.Text(api.Matches(tunerPreviewID))},
		{Name: "start", Check: trimTimeInput}, {Name: "end", Check: trimTimeInput}}
	if confirm {
		spec = append(spec, api.Field{Name: "confirmation", Check: api.Text(api.Matches(dvrRevision))})
	}
	input, err := shaped(r, true, spec)
	if err != nil {
		return api.Response{}, err
	}
	id := input.text("recordingId")
	requested := trimRange{api.Number(input.value("start")), api.Number(input.value("end"))}
	plan, profile, err := t.reviewPlan(r, id, requested)
	if err != nil {
		return api.Response{}, err
	}
	check := func(s *api.Scope, message string) error {
		if s.Profile.ID != profile {
			return api.Fail(409, "The active profile changed.")
		}
		row, err := recordingRow(s, id)
		if err != nil {
			return err
		}
		source, err := t.dvr.trimSource(s, row, true)
		if err != nil {
			return err
		}
		if source.revision != plan.source.revision || !slices.Equal(source.permissions, plan.source.permissions) {
			return api.Fail(409, message)
		}
		return nil
	}
	if !confirm {
		preview := plan.preview
		if used, err := t.dvr.worker.archive.Usage(t.dvr.live.env.media, plan.source.storage); err == nil {
			available := max(0, int64(api.Number(t.dvr.live.env.maximumBytes))-used)
			preview.AvailableBytes = &available
		}
		err := r.ReadLive(func(s *api.Scope) error {
			if err := check(s, "The recording or your access changed. Review the trim again."); err != nil {
				return err
			}
			copy, err := firstRow(s, "SELECT recording_id FROM dvr_edit_links WHERE source_id=? AND range_key=? ORDER BY created_at DESC LIMIT 1", id, plan.rangeKey)
			preview.Existing = copy["recording_id"].JS()
			return err
		})
		return api.JSON(preview), err
	}
	const changed = "The recording, your access or the selected frames changed. Review the trim again."
	if input.text("confirmation") != plan.preview.Confirmation {
		return api.Response{}, api.Fail(409, changed)
	}
	job := newID()
	err = r.Write(func(w *api.Writing) error {
		if err := check(&w.Scope, changed); err != nil {
			return err
		}
		pending, err := firstRow(w, "SELECT id FROM dvr_edit_jobs WHERE confirmation=? AND "+trimActive, plan.preview.Confirmation)
		if err != nil {
			return err
		}
		if pending != nil {
			return api.Fail(409, "This trim is already waiting or in progress.")
		}
		copy, err := firstRow(w, "SELECT recording_id FROM dvr_edit_links WHERE source_id=? AND range_key=?", id, plan.rangeKey)
		if err != nil {
			return err
		}
		if copy != nil {
			return api.Fail(409, "A trimmed copy of exactly these frames already exists. Open it from the original’s trims.")
		}
		if err := trimCapacity(w, profile); err != nil {
			return err
		}
		_, err = w.Exec(`INSERT INTO dvr_edit_jobs (id,source_id,requester_id,requested_start,requested_end,start_time,
			end_time,source_revision,confirmation,copy_title,state,phase,message,created_at,updated_at)
			VALUES (?,?,?,?,?,?,?,?,?,?,'queued','waiting','Waiting for the recording encoder. The original is unchanged.',?,?)`,
			job, id, profile, requested.Start, requested.End, plan.preview.Start.Time, plan.preview.End.Time, plan.source.revision, plan.preview.Confirmation, plan.preview.Title, w.Now(), w.Now())
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	t.signal()
	return t.dvr.trimJobResponse(r, job, 201, true)
}

func (t *dvrTrim) reviewPlan(r *api.Request, id string, requested trimRange) (trimPlan, string, error) {
	var source trimSource
	var profile string
	claim, err := r.AcquireClaim(r.Context(), "trim", []api.ClaimResource{api.RecordingScope(id)}, func(s *api.Scope) error {
		row, err := recordingRow(s, id)
		if err != nil {
			return err
		}
		profile = s.Profile.ID
		source, err = t.dvr.trimSource(s, row, true)
		return err
	})
	if err != nil {
		return trimPlan{}, "", err
	}
	defer claim.Release()
	select {
	case t.preview <- struct{}{}:
		defer func() { <-t.preview }()
	default:
		return trimPlan{}, "", api.Fail(429, "Lantern is reviewing other trims. Try again in a moment.")
	}
	work, err := t.openTrimWork(source.storage, "preview-"+newID()+"-"+newID())
	if err != nil {
		return trimPlan{}, "", err
	}
	defer work.close()
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	defer context.AfterFunc(claim.Context(), cancel)()
	plan, err := t.analyseTrim(ctx, claim, source, work.root, requested)
	return plan, profile, err
}
