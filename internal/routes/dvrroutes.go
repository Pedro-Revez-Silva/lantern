package routes

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"slices"

	"lantern/internal/api"
	"lantern/internal/backgroundjobs"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/store"
)

const DVRCaptureGroup = "dvr-hls-capture"

var dvrReview = regexp.MustCompile(`^[a-f0-9]{32}\.[a-f0-9]{64}$`)
var dvrRevision = regexp.MustCompile(`^[a-f0-9]{64}$`)

var dvrTunerPolicyTables = []store.Table{
	{Name: "dvr_tuner_policy"},
	{Name: "dvr_tuner_policy_previews"},
	{Name: "dvr_tuner_policy_audit"},
}

var dvrCaptureTables = append(append(append([]store.Table{}, tvRefreshTables...), recordingTables...), append(api.ClaimTables,
	store.Table{Name: "dvr_recordings", Columns: []string{"programme_id", "lease_owner", "lease_until", "retry_at", "created_at", "updated_at", "source_key"}},
	store.Table{Name: "dvr_recording_guide_policy", Columns: []string{"recording_id", "policy", "programme_id", "namespace", "refused_at", "refused_reason"}},
	store.Table{Name: "dvr_tracks", Columns: []string{"track_index", "kind", "attributes"}},
	store.Table{Name: "dvr_fragments", Columns: []string{"source_key"}},
	store.Table{Name: "tv_programme_episode_evidence", Columns: []string{"namespace", "newness"}},
)...)

type DVRCapture struct {
	live         *liveRoutes
	worker       *captureWorker
	rules        *dvrRuleWorker
	episodeRules *dvrRuleWorker
	trim         *dvrTrim
}

func (d *DVRCapture) routes(live *liveRoutes) []api.Route {
	d.live = live
	withheld := live.env.withheld()
	if live.env.tv.TunerOwner != "lanternd" {
		withheld = "LANTERN_TV_TUNER_OWNER must be lanternd"
	}
	group := []api.Route{
		{Method: http.MethodGet, Path: "recordings/plan", Handle: d.plan},
		{Method: http.MethodPost, Path: "recordings/:recording/priority/*", Handle: d.priority},
		{Method: http.MethodPost, Path: "recordings/:recording/schedule/*", Handle: d.schedule},
		{Method: http.MethodPost, Path: "recordings/:recording/control/*", Handle: d.control},
		{Method: http.MethodPost, Path: "recordings/:recording/metadata/*", Handle: d.metadata},
		{Method: "*", Path: "recordings/...alias", Where: recordingEmptyComponent, Handle: d.emptyComponent},
	}
	for i := range group {
		group[i].Group, group[i].NotReady = DVRCaptureGroup, "native HLS capture review pending"
		group[i].Withheld, group[i].Tables, group[i].StartupOnly = withheld, dvrCaptureTables, true
	}
	for _, path := range []string{"manage/tuner-policy", "manage/tuner-policy/...tunerPath"} {
		group = append(group, api.Route{
			Method: "*", Path: path, Handle: d.tunerPolicy, Group: DVRCaptureGroup,
			NotReady: "native HLS capture review pending", Withheld: withheld, StartupOnly: true,
			Tables: append(append([]store.Table{}, dvrCaptureTables...), dvrTunerPolicyTables...),
		})
	}
	for _, path := range []string{"dvr-rules", "dvr-rules/...rulePath"} {
		group = append(group, api.Route{
			Method: "*", Path: path, Handle: d.recordingRules, Group: DVRCaptureGroup,
			NotReady: "native HLS capture review pending", Withheld: withheld, StartupOnly: true,
			Tables: []store.Table{{Name: "dvr_rules", Columns: []string{"priority", "airing_policy"}},
				{Name: "dvr_rule_matches"}, {Name: "dvr_rule_events"}},
		})
	}
	for _, path := range []string{"dvr-episodes/rules", "dvr-episodes/rules/...episodeRulePath"} {
		group = append(group, api.Route{
			Method: "*", Path: path, Handle: d.episodeRuleHTTP, Group: DVRCaptureGroup,
			NotReady: "native HLS capture review pending", Withheld: withheld, StartupOnly: true,
			Tables: []store.Table{{Name: "dvr_episode_rules"}, {Name: "dvr_episode_links"},
				{Name: "dvr_recording_episode_identity"}, {Name: "dvr_episode_rule_channels"},
				{Name: "dvr_episode_rule_episodes"}, {Name: "dvr_episode_rule_matches"}, {Name: "dvr_episode_rule_events"},
				{Name: "dvr_episode_rule_previews"}},
		})
	}
	group = append(group, api.Route{
		Method: "*", Path: "tv/programmes/*", Handle: d.programmeSearchHTTP,
		Group: DVRCaptureGroup, NotReady: "native HLS capture review pending",
		Withheld: withheld, StartupOnly: true, Tables: []store.Table{{Name: "tv_programme_review_receipts"}},
	})
	group = append(group, api.Route{
		Method: "*", Path: "dvr-episodes/*", Handle: d.episodeBrowseHTTP,
		Group: DVRCaptureGroup, NotReady: "native HLS capture review pending",
		Withheld: withheld, StartupOnly: true, Tables: []store.Table{{Name: "dvr_episode_link_previews"}, {Name: "dvr_episode_link_changes"}},
	})
	for _, path := range []string{"recording-edits", "recording-edits/...trimPath"} {
		group = append(group, api.Route{Method: "*", Path: path, Handle: d.recordingEdits, Group: DVRCaptureGroup,
			NotReady: "native HLS capture review pending", Withheld: withheld, StartupOnly: true,
			Tables: []store.Table{{Name: "dvr_edit_jobs"}, {Name: "dvr_edit_links"}}})
	}
	return group
}

func (d *DVRCapture) prepare(k *api.Kernel) {
	if d.worker != nil {
		return
	}
	d.worker = newCaptureWorker(k, d.live)
	d.rules = newDVRRuleWorker(d, k)
	d.episodeRules = newDVRRuleWorker(d, k)
	d.episodeRules.episode = true
	d.trim = newDVRTrim(d, k)
}

func (d *DVRCapture) timers() map[string]backgroundjobs.Timer {
	return map[string]backgroundjobs.Timer{
		"dvr-capture":       {Run: d.worker.Run, Wake: d.worker.Wake},
		"dvr-edits":         {Run: d.trim.run, Wake: d.trim.signal},
		"dvr-rules":         {Run: d.rules.Run, Wake: d.rules.Wake},
		"dvr-episode-rules": {Run: d.episodeRules.Run, Wake: d.episodeRules.Wake},
	}
}

func (d *DVRCapture) Start(ctx context.Context, k *api.Kernel, startTimers bool) error {
	l := d.live
	if err := l.checkOwner(); err != nil {
		return err
	}
	if !l.env.recordsConfig && !l.standalone {
		return errors.New("dvr-hls-capture requires a configured recordings root")
	}
	if l.viewers.policyErr != nil {
		return errors.New(tvInvalidGroups)
	}
	d.prepare(k)
	if !l.env.recordsConfig {
		l.start(k)
		return nil
	}
	if err := d.worker.Recover(ctx); err != nil {
		return err
	}
	l.start(k)
	l.catalog.rulesWake = d.wakeRules
	d.trim.sweep(ctx)
	if startTimers {
		for _, timer := range d.timers() {
			k.Go(timer.Run)
		}
	}
	return nil
}

func (d *DVRCapture) wakeRules() {
	d.rules.Wake()
	d.episodeRules.Wake()
}

func (d *DVRCapture) Dispatch(ctx context.Context, recording string) (bool, error) {
	if d.worker == nil {
		return false, errors.New("DVR capture has not started")
	}
	return d.worker.Dispatch(ctx, recording)
}

func (d *DVRCapture) response(r *api.Request, id string, status int) (api.Response, error) {
	return d.scheduleResponse(r, id, status, "")
}

func (d *DVRCapture) scheduleResponse(r *api.Request, id string, status int, review string) (api.Response, error) {
	var dto recordingDTO
	err := r.Read(func(s *api.Scope) error {
		if s.Profile.ID != r.Profile.ID {
			return api.Fail(409, api.MessageProfileSwitched)
		}
		row, err := recordingRow(s, id)
		if err != nil {
			return err
		}
		dto, err = d.live.env.dto(s, s.Profile, row)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if review != "" {
		return api.Response{Status: status, Body: struct {
			recordingDTO
			ReviewOutcome string `json:"reviewOutcome"`
		}{dto, review}}, nil
	}
	return api.Response{Status: status, Body: dto}, nil
}

func captureWriteActor(r *api.Request, w *api.Writing) error {
	if r.Profile.ID != w.Profile.ID {
		return api.Fail(409, api.MessageProfileSwitched)
	}
	return nil
}

func (d *DVRCapture) control(r *api.Request) (api.Response, error) {
	input, err := shaped(r, true, []api.Field{{Name: "action", Check: api.OneOf("stop", "retry")}})
	if err != nil {
		return api.Response{}, err
	}
	id, action := r.Param("recording"), input.text("action")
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
		if !manage {
			return api.Fail(403, "Only the owner, household manager or server administrator can manage this recording.")
		}
		if action == "retry" {
			return d.retry(w, id, row)
		}
		if !jsEqual(row["state"], "scheduled") && !jsEqual(row["state"], "recording") {
			return api.Fail(409, "This recording is no longer running.")
		}
		_, err = w.Exec("UPDATE dvr_recordings SET state='cancelled',message='Stopped by a viewer. Captured media is retained.',updated_at=? WHERE id=?", w.Now(), id)
		if err != nil {
			return err
		}
		return dvrEvent(w, id, action, "Recording stopped; existing media is preserved.")
	})
	if err != nil {
		return api.Response{}, err
	}
	d.worker.Interrupt(id)
	d.worker.Wake()
	return d.response(r, id, http.StatusOK)
}

func (d *DVRCapture) retry(w *api.Writing, id string, row media.Row) error {
	profile, found, err := w.LiveProfile(api.JSString(row["profile_id"].JS()))
	if err != nil {
		return err
	}
	if !found {
		return api.Fail(403, "The recording owner is unavailable.")
	}
	if !profile.CanRecord {
		return api.Fail(403, "Recording is disabled for this profile or household.")
	}
	if api.Number(row["ends_at"].JS()) <= float64(w.Now()) {
		return api.Fail(409, "This programme has ended. Its captured media and history are retained.")
	}
	if !slices.Contains(terminalRecording, api.JSString(row["state"].JS())) {
		return api.Fail(409, "This recording is already scheduled or running.")
	}
	state, err := recordingMediaState(w, id)
	if err != nil {
		return err
	}
	if state != "available" {
		return api.Fail(409, "This recording’s media is unavailable now. Its history is retained.")
	}
	if row["programme_id"].Truthy() {
		duplicate, err := firstRow(w, `SELECT id FROM dvr_recordings WHERE profile_id=? AND channel_id=? AND programme_id=?
			AND id<>? AND state IN ('scheduled','recording','complete') LIMIT 1`, profile.ID, row["channel_id"].JS(), row["programme_id"].JS(), id)
		if err != nil {
			return err
		}
		if duplicate != nil {
			return api.Fail(409, "Another recording already covers this programme. Existing media and history are kept.")
		}
	}
	snapshot, err := dvrEpisodeSnapshot(w, id)
	if err != nil {
		return err
	}
	if snapshot != nil {
		claim, err := dvrEpisodeClaim(w, tunerRowText(snapshot, "profile_id"), tunerRowText(snapshot, "episode_id"), id, true)
		if err != nil {
			return err
		}
		if claim != nil {
			return api.Fail(409, "Another recording already covers this Lantern episode for this profile. Existing media and history are kept.")
		}
	}
	_, err = w.Exec("UPDATE dvr_recordings SET state='scheduled',retry_at=0,lease_owner=NULL,lease_until=0,message='Retry requested.',updated_at=? WHERE id=?", w.Now(), id)
	if err != nil {
		return err
	}
	return dvrEvent(w, id, "retry", "Viewer requested a retry for the remaining programme time.")
}

func (d *DVRCapture) metadata(r *api.Request) (api.Response, error) {
	input, err := shaped(r, true, []api.Field{
		{Name: "title", Check: api.Text(api.Trim, api.Length(1, 200))},
		{Name: "description", Check: api.Text(api.Length(0, 4000))},
		{Name: "revision", Check: api.Text(api.Matches(dvrRevision)), Optional: true},
	})
	if err != nil {
		return api.Response{}, err
	}
	id, title, description := r.Param("recording"), input.text("title"), jsstring.Trim(input.text("description"))
	err = r.Write(func(w *api.Writing) error {
		if err := captureWriteActor(r, w); err != nil {
			return err
		}
		row, err := recordingRow(w, id)
		if err != nil {
			return err
		}
		age, err := d.live.env.classification(w, row)
		if err != nil {
			return err
		}
		manage, err := canManageRecording(w, w.Profile, row)
		if err != nil {
			return err
		}
		if !manage {
			return api.Fail(403, "Only the recording owner or a manager can edit this recording.")
		}
		if !recordingAllowed(w.Profile, age) {
			return api.Fail(403, "This recording is unavailable under your content limits.")
		}
		if revision := input.text("revision"); revision != "" {
			raw, err := jsjson.Marshal([]any{id, row["title"].JS(), row["description"].JS()})
			if err != nil {
				return err
			}
			if digestText(string(raw)) != revision {
				return api.Fail(409, "Recording details changed. Refresh and review the latest details before saving.")
			}
		}
		if jsstring.Length(title) > 200 || jsstring.Length(description) > 4000 {
			return api.Fail(400, "Use a title up to 200 characters and description up to 4000 characters.")
		}
		if jsEqual(row["title"], title) && jsEqual(row["description"], description) {
			return nil
		}
		if _, err := w.Exec("UPDATE dvr_recordings SET title=?,description=?,updated_at=? WHERE id=?", jsstring.WellFormed(title), jsstring.WellFormed(description), w.Now(), id); err != nil {
			return err
		}
		return dvrEvent(w, id, "metadata-updated", "The recording title or description was edited. Capture, content limits and viewing history are unchanged.")
	})
	if err != nil {
		return api.Response{}, err
	}
	return d.response(r, id, http.StatusOK)
}

func dvrEvent(w *api.Writing, recording, kind, message string) error {
	_, err := w.Exec("INSERT INTO dvr_events VALUES (?,?,?,?,?)", newID(), recording, kind, message, w.Now())
	return err
}

func (l *liveRoutes) start(k *api.Kernel) {
	l.viewers.start(k, l.check)
	k.OnClose(l.provider.Close)
	l.setupArchive(k)
}
