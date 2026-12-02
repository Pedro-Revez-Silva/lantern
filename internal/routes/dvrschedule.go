package routes

import (
	"math"
	"net/http"

	"lantern/internal/api"
	"lantern/internal/media"
)

var scheduleFields = []api.Field{
	{Name: "programmeId", Check: api.Text(api.Length(0, 150)), Optional: true},
	{Name: "durationSeconds", Check: api.Integer(10, 28800), Optional: true},
	{Name: "paddingBeforeSeconds", Check: api.Integer(0, 1800), Optional: true},
	{Name: "paddingAfterSeconds", Check: api.Integer(0, 3600), Optional: true},
	{Name: "priority", Check: api.Integer(0, 100), Optional: true},
	{Name: "review", Check: api.Text(api.Matches(dvrReview)), Optional: true},
}

func validRecordingPadding(before, after any) bool {
	b, validBefore := cleanupRevision(before)
	a, validAfter := cleanupRevision(after)
	return validBefore && b <= 1800 && validAfter && a <= 3600
}

func (d *DVRCapture) schedule(r *api.Request) (api.Response, error) {
	input, err := shaped(r, true, scheduleFields)
	if err != nil {
		return api.Response{}, err
	}
	if input.present("review") {
		if !input.present("programmeId") || input.present("durationSeconds") || !input.present("paddingBeforeSeconds") ||
			!input.present("paddingAfterSeconds") || !input.present("priority") {
			return api.Response{}, api.Fail(400, api.MessageInvalidFields)
		}
	}
	if !d.live.env.recordsConfig {
		return api.Response{}, api.Fail(409, media.MessageArchiveUnconfigured)
	}
	if r.Profile.AccountID == "demo-household" {
		return api.Response{}, api.Fail(403, "The recording owner is unavailable.")
	}
	if !r.Profile.CanRecord {
		return api.Response{}, api.Fail(403, "Recording is disabled for this profile or household.")
	}
	if d.live.catalog.publishesGuide {
		if err := d.live.catalog.refresh(r.Context(), false, r.Write); err != nil {
			return api.Response{}, err
		}
	}
	var revision string
	err = r.Read(func(s *api.Scope) error {
		if _, _, err := d.schedulingChannel(s, r.Param("recording")); err != nil {
			return err
		}
		revision, err = liveCatalogRevision(s)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	channel, id := r.Param("recording"), newID()
	var receipt *programmeReviewReceipt
	if input.present("review") {
		receipt, err = newProgrammeReviewReceipt(channel, input)
		if err != nil {
			return api.Response{}, err
		}
	}
	item := d.live.catalog.playbackChannel(r.Context(), channel, revision)
	if item.URL == nil {
		return api.Response{}, api.Fail(409, "Refresh the IPTV source before scheduling this channel.")
	}
	source := d.live.providerSource(item)
	binding := d.live.recordingBinding(item, source)
	d.worker.serial.Lock()
	defer d.worker.serial.Unlock()
	outcome, status := "", http.StatusCreated
	err = r.Write(func(w *api.Writing) error {
		if err := captureWriteActor(r, w); err != nil {
			return err
		}
		if !w.Profile.CanRecord {
			return api.Fail(403, "Recording is disabled for this profile or household.")
		}
		row, floor, err := d.schedulingChannel(&w.Scope, channel)
		if err != nil {
			return err
		}
		current, err := liveCatalogRevision(w)
		if err != nil {
			return err
		}
		if current != revision {
			return api.Fail(409, captureSourceChanged)
		}
		if err := d.live.verifyRecordingProgramme(w, source); err != nil {
			return err
		}
		if receipt != nil {
			existing, err := receipt.replay(w)
			if err != nil {
				return err
			}
			if existing != "" {
				id, outcome, status = existing, "existing", http.StatusOK
				return nil
			}
			if err := d.verifyReviewedProgramme(w, receipt); err != nil {
				return err
			}
		}
		if err := d.insertSchedule(w, id, binding, input, row, floor); err != nil {
			return err
		}
		if receipt != nil {
			outcome = "created"
			return receipt.remember(w, id)
		}
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	response, err := d.scheduleResponse(r, id, status, outcome)
	d.worker.Wake()
	return response, err
}

func (d *DVRCapture) schedulingChannel(s *api.Scope, channel string) (media.Row, any, error) {
	if d.live.viewers.policyErr != nil {
		return nil, nil, api.Fail(503, tvInvalidGroups)
	}
	if d.live.catalog.selection.problem != "" {
		return nil, nil, api.Fail(503, tvInvalidProgrammeSelection)
	}
	model := tvGuideModel{tvGuideSnapshot: tvGuideSnapshot{Demo: s.DemoFlag() != 0, Configured: d.live.env.tv.Playlist != "",
		Bindings: map[string]string{channel: d.live.catalog.selection.binding(channel)}},
		queries: d.live.env, scope: s}
	row, err := firstRow(s, "SELECT * FROM tv_channels WHERE id=? AND present=1", channel)
	if err != nil {
		return nil, nil, err
	}
	floor, visible, err := model.visible(row)
	switch {
	case err != nil:
		return nil, nil, err
	case !visible:
		return nil, nil, api.Fail(404, liveChannelGone)
	case row["sample"].Truthy():
		return nil, nil, api.Fail(409, "Demo trailers cannot be recorded.")
	default:
		return row, floor, nil
	}
}

func (d *DVRCapture) insertSchedule(w *api.Writing, id, binding string, input fields, channel media.Row, floor any) error {
	programme, age, err := d.schedulingProgramme(w, channel, input.text("programmeId"), floor)
	if err != nil {
		return err
	}
	beforeValue := valueOr(input, "paddingBeforeSeconds", float64(0))
	afterValue := valueOr(input, "paddingAfterSeconds", float64(0))
	priorityValue := valueOr(input, "priority", float64(50))
	if priorityValue == nil {
		priorityValue = float64(50)
	}
	priority, valid := cleanupRevision(priorityValue)
	if !valid || priority > 100 {
		return api.Fail(400, "Choose a recording priority from 0 to 100.")
	}
	if beforeValue == nil {
		beforeValue = float64(0)
	}
	if afterValue == nil {
		afterValue = float64(0)
	}
	if !validRecordingPadding(beforeValue, afterValue) {
		return api.Fail(400, "Padding must be up to 30 minutes before and 60 minutes after a programme.")
	}
	before, after := api.Number(beforeValue), api.Number(afterValue)
	now := float64(w.Now())
	start, end := now, now+1800000
	title, description := channel["name"].JS(), any("Manual live TV recording")
	var programmeID any
	if programme == nil {
		if before != 0 || after != 0 {
			return api.Fail(400, "Padding applies to guide programmes; choose a duration for a manual recording.")
		}
		if input.present("durationSeconds") {
			end = start + api.Number(input.value("durationSeconds"))*1000
		}
	} else {
		from, err := captureTime(programme, "starts_at")
		if err != nil {
			return err
		}
		if from > now+7*86400000 {
			return api.Fail(400, "Choose a programme that has not ended and starts within seven days.")
		}
		if programme["ends_at"].IsNull() {
			return api.Fail(400, "Choose a known programme end within eight hours and seven days.")
		}
		until, err := captureTime(programme, "ends_at")
		if err != nil {
			return err
		}
		if until <= now {
			return api.Fail(400, "Choose a programme that has not ended and starts within seven days.")
		}
		start, end = max(now, from-before*1000), until+after*1000
		title, description, programmeID = programme["title"].JS(), programme["description"].JS(), programme["id"].JS()
	}
	if math.IsNaN(start) || math.IsNaN(end) || end <= start || end-start > 8*3600000 || start > now+7*86400000 {
		return api.Fail(400, "Choose a known programme end within eight hours and seven days.")
	}
	var count int
	if err := w.QueryRow("SELECT COUNT(*) FROM dvr_recordings WHERE profile_id=? AND state IN ('scheduled','recording')", w.Profile.ID).Scan(&count); err != nil {
		return err
	}
	if count >= 10 {
		return api.Fail(409, "This profile already has ten scheduled or active recordings.")
	}
	if programmeID != nil {
		existing, err := firstRow(w, "SELECT id FROM dvr_recordings WHERE profile_id=? AND programme_id=? AND state IN ('scheduled','recording','complete')", w.Profile.ID, programmeID)
		if err != nil {
			return err
		}
		if existing != nil {
			return api.Fail(409, "You already scheduled this programme.")
		}
	}
	_, err = w.Exec(`INSERT INTO dvr_recordings (id,profile_id,channel_id,programme_id,title,description,starts_at,ends_at,age_rating,source_key,created_at,updated_at,padding_before,padding_after,priority)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, w.Profile.ID, channel["id"].JS(), programmeID, title, description, start, end, age, binding, w.Now(), w.Now(), before, after, priority)
	if err != nil {
		return err
	}
	return dvrEvent(w, id, "scheduled", "Recording scheduled. Captured media is kept.")
}

func (d *DVRCapture) schedulingProgramme(w *api.Writing, channel media.Row, id string, floor any) (media.Row, any, error) {
	if id == "" {
		return nil, floor, nil
	}
	guide, err := d.live.env.tvGuideState(w, channel, d.live.catalog.selection.binding(tunerRowText(channel, "id")))
	if err != nil {
		return nil, nil, err
	}
	var row media.Row
	if guide.status == "matched" {
		row, err = firstRow(w, `SELECT p.*,r.ratings FROM tv_programmes p LEFT JOIN tv_programme_ratings r ON p.id=r.programme_id
			WHERE p.id=? AND p.channel_id=?`, id, channel["id"].JS())
		if err != nil {
			return nil, nil, err
		}
	}
	if row == nil {
		return nil, nil, api.Fail(409, "Refresh the current guide before scheduling this programme.")
	}
	age, err := d.live.env.programmeAge(w, floor, row)
	if err != nil {
		return nil, nil, err
	}
	if !recordingAllowed(w.Profile, age) {
		return nil, nil, api.Fail(403, "This programme is unavailable for this profile.")
	}
	if age == nil {
		age = floor
	}
	return row, age, nil
}
