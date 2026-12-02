package routes

import (
	"context"
	"database/sql"
	"errors"
	"math"
	"net/http"
	"regexp"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/store"
)

const tunerPolicyPausedMessage = "Paused because the administrator who confirmed it can no longer manage this server. Recordings and live TV share tuners first come, first served. Review and confirm again to resume."

var tunerPreviewID = regexp.MustCompile(`^[a-f0-9]{32}$`)

func tunerRowInt(row media.Row, key string) int64 {
	v, _ := row[key].JS().(float64)
	return int64(v)
}

func tunerNumber(value any) float64 {
	if number, ok := value.(float64); ok {
		return number
	}
	return math.NaN()
}

func tunerRowText(row media.Row, key string) string {
	v, _ := row[key].Text()
	return v
}

type savedTunerPolicy struct {
	state, mode, message string
	actor, account       sql.NullString
	confirmed            sql.NullInt64
	lead, revision       int64
	actorLive            bool
}

func readDVRTunerPolicy(q recordingQueries) (savedTunerPolicy, error) {
	p := savedTunerPolicy{state: "off", mode: "share", lead: 120}
	table, err := firstRow(q, "SELECT 1 FROM sqlite_master WHERE name='dvr_tuner_policy' AND type='table'")
	if err != nil || table == nil {
		return p, err
	}
	var lead store.Value
	err = q.QueryRow(`SELECT t.state,t.mode,t.lead_seconds,t.actor_id,t.actor_account_id,t.revision,t.message,t.confirmed_at,
		EXISTS (SELECT 1 FROM profiles p JOIN accounts a ON a.id=p.account_id
			WHERE p.id=t.actor_id AND a.id=t.actor_account_id AND p.disabled=0 AND a.disabled=0
				AND p.is_manager=1 AND a.is_admin=1 AND a.id<>'demo-household')
		FROM dvr_tuner_policy t WHERE t.id=1`).
		Scan(&p.state, &p.mode, &lead, &p.actor, &p.account, &p.revision, &p.message, &p.confirmed, &p.actorLive)
	if errors.Is(err, sql.ErrNoRows) {
		return p, nil
	}
	if seconds, ok := cleanupRevision(lead.JS()); ok && seconds <= 300 {
		p.lead = seconds
	}
	return p, err
}

func (p savedTunerPolicy) needsPause() bool { return p.state == "on" && !p.actorLive }

func (p savedTunerPolicy) visibility() dvrTunerVisibility {
	out := dvrTunerVisibility{Mode: "share", State: p.state, Lead: p.lead}
	if p.needsPause() {
		out.State = "paused"
	} else if p.state == "on" {
		out.Mode = p.mode
	}
	return out
}

type tunerPolicyWriting interface {
	recordingQueries
	Exec(query string, args ...any) (sql.Result, error)
	Now() int64
}

func writeTunerAudit(w tunerPolicyWriting, kind string, p savedTunerPolicy, mode string, lead int64, actor any) error {
	if _, err := w.Exec(`INSERT INTO dvr_tuner_policy_audit
		(id,at,kind,base_revision,revision,mode,lead_seconds,actor_id) VALUES (?,?,?,?,?,?,?,?)`,
		newID(), w.Now(), kind, p.revision, p.revision+1, mode, lead, actor); err != nil {
		return err
	}
	_, err := w.Exec("DELETE FROM dvr_tuner_policy_audit WHERE id NOT IN (SELECT id FROM dvr_tuner_policy_audit ORDER BY at DESC,rowid DESC LIMIT 500)")
	return err
}

func clearTunerReviews(w tunerPolicyWriting) error {
	_, err := w.Exec("DELETE FROM dvr_tuner_policy_previews WHERE confirmed_at IS NULL")
	return err
}

func pauseDVRTunerPolicy(w tunerPolicyWriting) (savedTunerPolicy, error) {
	p, err := readDVRTunerPolicy(w)
	if err != nil || !p.needsPause() {
		return p, err
	}
	if _, err := w.Exec("UPDATE dvr_tuner_policy SET state='paused',revision=revision+1,message=?,updated_at=? WHERE id=1",
		tunerPolicyPausedMessage, w.Now()); err != nil {
		return p, err
	}
	if err := writeTunerAudit(w, "paused", p, p.mode, p.lead, nil); err != nil {
		return p, err
	}
	p.state, p.message, p.revision = "paused", tunerPolicyPausedMessage, p.revision+1
	return p, clearTunerReviews(w)
}

func (l *liveRoutes) checkTunerPolicyActor(ctx context.Context, k *api.Kernel) error {
	if err := l.checkOwner(); err != nil {
		return err
	}
	var pending bool
	err := k.BackgroundRead(ctx, func(b *api.Background) error {
		p, err := readDVRTunerPolicy(b)
		pending = p.needsPause()
		return err
	})
	if err != nil || !pending {
		return err
	}
	return k.BackgroundWrite(ctx, func(b *api.Background) error {
		if err := l.checkOwner(); err != nil {
			return err
		}
		_, err := pauseDVRTunerPolicy(b)
		return err
	})
}

func (l *liveRoutes) eligibleTunerCaptures(s *api.Scope, now, lead int64) ([]dvrForecast, bool, error) {
	captures := make([]dvrForecast, 0)
	if !l.env.recordsConfig {
		return captures, true, nil
	}
	rows, err := scanRows(s, `SELECT * FROM dvr_recordings
		WHERE ends_at>? AND (state='recording' OR (state='scheduled' AND MAX(starts_at,retry_at)<=?))
		ORDER BY priority DESC,starts_at,created_at,id LIMIT 257`, now, now+lead*1000)
	if err != nil || len(rows) > 256 {
		return nil, false, err
	}
	catalog := l.catalog.currentCatalog()
	revision, err := liveCatalogRevision(s)
	if err != nil || catalog.revision != revision || l.catalog.selection.problem != "" {
		return captures, err == nil, err
	}
	for _, row := range rows {
		if capture, ok := l.eligibleTunerCapture(s, catalog, now, row); ok {
			captures = append(captures, capture)
		}
	}
	return captures, true, nil
}

func (l *liveRoutes) eligibleTunerCapture(s *api.Scope, catalog tvCatalog, now int64, row media.Row) (dvrForecast, bool) {
	id := tunerRowText(row, "id")
	channel := tunerRowText(row, "channel_id")
	item := catalog.channels[channel]
	if item.URL == nil {
		return dvrForecast{}, false
	}
	source := l.providerSource(item)
	if l.recordingBinding(item, source) != tunerRowText(row, "source_key") {
		return dvrForecast{}, false
	}
	owner, found, err := s.LiveProfile(tunerRowText(row, "profile_id"))
	if err != nil || !found || !owner.CanRecord {
		return dvrForecast{}, false
	}
	start := api.Number(row["starts_at"].JS())
	end := row["ends_at"].JS()
	active := jsEqual(row["state"], "recording") && api.Number(row["lease_until"].JS()) >= float64(now)
	var extra float64
	if active {
		extra = 8000
		start = tunerNumber(row["starts_at"].JS())
	} else {
		start = max(start, api.Number(row["retry_at"].JS()))
	}
	act := s.As(owner)
	if start <= float64(now) || active {
		sample, err := l.checkScope(act, channel)
		if err != nil || sample {
			return dvrForecast{}, false
		}
	} else {
		entry, err := firstRow(act, "SELECT * FROM tv_channels WHERE id=? AND present=1", channel)
		model := tvGuideModel{tvGuideSnapshot: tvGuideSnapshot{Configured: l.env.tv.Playlist != "",
			Bindings: map[string]string{channel: l.catalog.selection.binding(channel)}}, queries: l.env, scope: act}
		_, visible, visibilityErr := model.visible(entry)
		if err != nil || visibilityErr != nil || !visible || entry["sample"].Truthy() {
			return dvrForecast{}, false
		}
	}
	if entry, selected := l.catalog.selection.entries[channel]; selected && verifyTVProgramme(act, channel, source.address, entry) != nil {
		return dvrForecast{}, false
	}
	if !active {
		if reason, _, err := l.readCaptureEpisodeCheck(act, id, channel); err != nil || reason != "" {
			return dvrForecast{}, false
		}
		run := captureRun{recording: id, channel: channel, live: l}
		if reason, err := run.readGuideAdmission(act); err != nil || reason != "" {
			return dvrForecast{}, false
		}
	}
	return dvrForecast{id: id, channel: channel, source: tunerSource(source), group: source.group.ID,
		start: start, end: tunerNumber(api.AddNumber(end, extra)), active: active,
		created: tunerNumber(row["created_at"].JS()), priority: tunerNumber(row["priority"].JS())}, true
}

func (l *liveRoutes) admitNewViewer(r *api.Request, source liveSource, snapshot tunerSnapshot) error {
	return r.Read(func(s *api.Scope) error {
		if r.Profile.ID != s.Profile.ID {
			return api.Fail(409, api.MessageProfileSwitched)
		}
		p, err := readDVRTunerPolicy(s)
		if err != nil || p.visibility().Mode == "share" {
			return err
		}
		captures, complete, err := l.eligibleTunerCaptures(s, snapshot.now, p.lead)
		if err != nil {
			return err
		}
		if !complete {
			return api.Fail(409, tunerIncomplete)
		}
		if message := tunerReservation(snapshot, captures, source); message != tunerAllowed {
			return api.Fail(409, message)
		}
		return nil
	})
}

func dvrTunerAdmin(s *api.Scope) error {
	if s.Profile.AccountID == api.DemoHousehold {
		return api.Fail(403, "Demo profiles cannot manage the tuner policy. Use a native administrator.")
	}
	_, err := s.RequireAdministrator()
	return err
}

type tunerImpact struct {
	LiveChannels      int  `json:"liveChannels"`
	LiveViewers       int  `json:"liveViewers"`
	RecordingChannels int  `json:"recordingChannels"`
	ImminentCaptures  int  `json:"imminentCaptures"`
	StoppableChannels int  `json:"stoppableChannels"`
	Complete          bool `json:"complete"`
}

func (d *DVRCapture) tunerImpact(s *api.Scope, snapshot tunerSnapshot, mode string, lead int64) (tunerImpact, error) {
	result := tunerImpact{}
	for _, slot := range snapshot.slots {
		if strings.HasPrefix(slot.key, "\x01") {
			continue
		}
		result.LiveChannels++
		result.LiveViewers += slot.viewers
		if slot.protected {
			result.RecordingChannels++
		}
		if mode == "preempt" && !slot.protected && !slot.closing && slot.viewers > 0 {
			result.StoppableChannels++
		}
	}
	captures, complete, err := d.live.eligibleTunerCaptures(s, snapshot.now, lead)
	result.Complete = complete
	for _, capture := range captures {
		if !capture.active {
			result.ImminentCaptures++
		}
	}
	return result, err
}

type tunerPolicyView struct {
	Mode           string `json:"mode"`
	State          string `json:"state"`
	SavedMode      string `json:"savedMode"`
	Lead           int64  `json:"leadSeconds"`
	Revision       int64  `json:"revision"`
	ConfirmedAt    any    `json:"confirmedAt"`
	ConfirmedBy    any    `json:"confirmedBy"`
	ConfirmedByYou bool   `json:"confirmedByYou"`
	Message        string `json:"message"`
}

type tunerBudgets struct {
	Limit  int  `json:"limit"`
	Groups bool `json:"tunerGroups"`
}

type tunerLeadBounds struct {
	Min     int `json:"min"`
	Max     int `json:"max"`
	Default int `json:"default"`
}

type tunerPolicyLimits struct {
	Lead    tunerLeadBounds `json:"leadSeconds"`
	Preview int             `json:"previewMinutes"`
}

type tunerStatusDTO struct {
	Policy tunerPolicyView   `json:"policy"`
	Tuners tunerBudgets      `json:"tuners"`
	Impact tunerImpact       `json:"impact"`
	Limits tunerPolicyLimits `json:"limits"`
}

func (d *DVRCapture) tunerStatus(r *api.Request) (tunerStatusDTO, error) {
	var result tunerStatusDTO
	if err := r.Read(func(s *api.Scope) error { return dvrTunerAdmin(s) }); err != nil {
		return result, err
	}
	if err := d.live.checkTunerPolicyActor(r.Context(), d.live.viewers.kernel); err != nil {
		return result, err
	}
	snapshot := d.live.viewers.tunerSnapshot(r.Now())
	err := r.Read(func(s *api.Scope) error {
		if err := dvrTunerAdmin(s); err != nil {
			return err
		}
		p, err := readDVRTunerPolicy(s)
		if err != nil {
			return err
		}
		var confirmedAt, confirmedBy any
		if p.state != "off" {
			if p.confirmed.Valid {
				confirmedAt = p.confirmed.Int64
			}
			if p.actor.Valid {
				row, err := firstRow(s, "SELECT name FROM profiles WHERE id=?", p.actor.String)
				if err != nil {
					return err
				}
				confirmedBy = row["name"].JS()
			}
		}
		visible := p.visibility()
		impact, err := d.tunerImpact(s, snapshot, visible.Mode, p.lead)
		if err != nil {
			return err
		}
		result = tunerStatusDTO{
			Policy: tunerPolicyView{Mode: visible.Mode, State: visible.State, SavedMode: p.mode, Lead: p.lead,
				Revision: p.revision, ConfirmedAt: confirmedAt, ConfirmedBy: confirmedBy,
				ConfirmedByYou: p.state != "off" && p.actor.String == s.Profile.ID, Message: p.message},
			Tuners: tunerBudgets{Limit: snapshot.limit, Groups: snapshot.groups != nil},
			Impact: impact,
			Limits: tunerPolicyLimits{Lead: tunerLeadBounds{Min: 0, Max: 300, Default: 120}, Preview: 10},
		}
		return nil
	})
	return result, err
}

func (d *DVRCapture) tunerPolicy(r *api.Request) (api.Response, error) {
	path := strings.Join(strings.FieldsFunc(r.Param("tunerPath"), func(c rune) bool { return c == '/' }), "/")
	if r.HTTP.Method == http.MethodGet && path == "" {
		status, err := d.tunerStatus(r)
		return api.JSON(status), err
	}
	if r.HTTP.Method != http.MethodGet {
		if err := r.RateLimit("tuner-policy:"+r.Device, 20); err != nil {
			return api.Response{}, err
		}
	}
	if r.HTTP.Method == http.MethodPost {
		switch {
		case path == "previews":
			return d.previewTunerPolicy(r)
		case path == "disable":
			return d.disableTunerPolicy(r)
		}
		parts := strings.Split(path, "/")
		if len(parts) == 3 && parts[0] == "previews" && parts[2] == "confirm" && tunerPreviewID.MatchString(parts[1]) {
			return d.confirmTunerPolicy(r, parts[1])
		}
	}
	return api.Response{}, api.Fail(404, "Unknown tuner policy endpoint.")
}

func writeTunerPolicy(r *api.Request, action func(*api.Writing, savedTunerPolicy) error) error {
	return r.Write(func(w *api.Writing) error {
		if err := captureWriteActor(r, w); err != nil {
			return err
		}
		if err := dvrTunerAdmin(&w.Scope); err != nil {
			return err
		}
		p, err := pauseDVRTunerPolicy(w)
		if err != nil {
			return err
		}
		return action(w, p)
	})
}

type tunerProposalDTO struct {
	Mode string `json:"mode"`
	Lead int64  `json:"leadSeconds"`
}

type tunerPreviewDTO struct {
	ID       string           `json:"id"`
	Digest   string           `json:"digest"`
	Created  int64            `json:"createdAt"`
	Expires  int64            `json:"expiresAt"`
	Revision int64            `json:"baseRevision"`
	Change   bool             `json:"change"`
	Proposal tunerProposalDTO `json:"proposal"`
	Impact   tunerImpact      `json:"impact"`
}

func (d *DVRCapture) previewTunerPolicy(r *api.Request) (api.Response, error) {
	input, err := shaped(r, true, []api.Field{
		{Name: "mode", Check: api.OneOf("reserve", "preempt")},
		{Name: "leadSeconds", Check: api.Integer(0, 300)},
		{Name: "expectedRevision", Check: api.Integer(0, 1<<53-1)},
	})
	if err != nil {
		return api.Response{}, err
	}
	mode, lead := input.text("mode"), int64(input.value("leadSeconds").(float64))
	id, now := newID(), r.Now()
	expires := now + 600_000
	var digest string
	var revision int64
	var change bool
	err = writeTunerPolicy(r, func(w *api.Writing, current savedTunerPolicy) error {
		revision, change = current.revision, current.state == "on"
		if revision != int64(input.value("expectedRevision").(float64)) {
			return api.Fail(409, "The tuner policy changed. Review the current policy again.")
		}
		if change && current.mode == mode && current.lead == lead {
			return api.Fail(400, "This tuner policy is already on.")
		}
		raw, err := jsjson.Marshal([]any{"dvr-tuner-policy-v1", id, w.Profile.ID, w.Profile.AccountID, revision, mode, lead, expires})
		if err != nil {
			return err
		}
		digest = digestText(string(raw))
		if _, err := w.Exec("DELETE FROM dvr_tuner_policy_previews WHERE expires_at<? AND (confirmed_at IS NULL OR confirmed_at<?)",
			now, now-86_400_000); err != nil {
			return err
		}
		if _, err := w.Exec("DELETE FROM dvr_tuner_policy_previews WHERE profile_id=? AND confirmed_at IS NULL", w.Profile.ID); err != nil {
			return err
		}
		if _, err := w.Exec(`DELETE FROM dvr_tuner_policy_previews WHERE confirmed_at IS NULL AND id NOT IN
			(SELECT id FROM dvr_tuner_policy_previews WHERE confirmed_at IS NULL ORDER BY created_at DESC LIMIT 49)`); err != nil {
			return err
		}
		_, err = w.Exec(`INSERT INTO dvr_tuner_policy_previews
			(id,profile_id,account_id,mode,lead_seconds,base_revision,change,digest,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
			id, w.Profile.ID, w.Profile.AccountID, mode, lead, revision, change, digest, now, expires)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	snapshot := d.live.viewers.tunerSnapshot(now)
	var impact tunerImpact
	err = r.Read(func(s *api.Scope) error {
		var err error
		impact, err = d.tunerImpact(s, snapshot, mode, lead)
		return err
	})
	return api.Response{Status: 201, Body: tunerPreviewDTO{
		ID: id, Digest: digest, Created: now, Expires: expires, Revision: revision, Change: change,
		Proposal: tunerProposalDTO{Mode: mode, Lead: lead}, Impact: impact,
	}}, err
}

func (d *DVRCapture) confirmTunerPolicy(r *api.Request, id string) (api.Response, error) {
	input, err := shaped(r, true, []api.Field{
		{Name: "digest", Check: api.Text(api.Matches(dvrRevision))},
		{Name: "acknowledge", Check: func(v any) (any, bool) { return v, v == true }},
	})
	if err != nil {
		return api.Response{}, err
	}
	var replayed, superseded bool
	err = writeTunerPolicy(r, func(w *api.Writing, p savedTunerPolicy) error {
		row, err := firstRow(w, `SELECT * FROM dvr_tuner_policy_previews WHERE id=? AND profile_id=? AND account_id=?`,
			id, w.Profile.ID, w.Profile.AccountID)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(404, "This review is unavailable. Review the tuner policy again.")
		}
		if !jsEqual(row["digest"], input.text("digest")) {
			return api.Fail(409, "This review does not match. Review the tuner policy again.")
		}
		if !row["confirmed_at"].IsNull() {
			replayed, superseded = true, p.revision != tunerRowInt(row, "confirmed_revision")
			return nil
		}
		if api.Number(row["expires_at"].JS()) <= float64(w.Now()) {
			return api.Fail(409, "This review expired. Review the tuner policy again.")
		}
		if p.revision != tunerRowInt(row, "base_revision") {
			return api.Fail(409, "The tuner policy changed since this review. Review it again.")
		}
		mode, lead, now := tunerRowText(row, "mode"), tunerRowInt(row, "lead_seconds"), w.Now()
		if mode != "reserve" && mode != "preempt" || lead < 0 || lead > 300 {
			return api.ErrUnproven
		}
		if _, err := w.Exec(`INSERT INTO dvr_tuner_policy
			(id,state,mode,lead_seconds,actor_id,actor_account_id,revision,message,confirmed_at,updated_at)
			VALUES (1,'on',?,?,?,?,?,'',?,?) ON CONFLICT(id) DO UPDATE SET state='on',mode=excluded.mode,
			lead_seconds=excluded.lead_seconds,actor_id=excluded.actor_id,actor_account_id=excluded.actor_account_id,
			revision=excluded.revision,message='',confirmed_at=excluded.confirmed_at,updated_at=excluded.updated_at`,
			mode, lead, w.Profile.ID, w.Profile.AccountID, p.revision+1, now, now); err != nil {
			return err
		}
		if _, err := w.Exec("UPDATE dvr_tuner_policy_previews SET confirmed_at=?,confirmed_revision=? WHERE id=?", now, p.revision+1, id); err != nil {
			return err
		}
		if err := clearTunerReviews(w); err != nil {
			return err
		}
		return writeTunerAudit(w, "confirmed", p, mode, lead, w.Profile.ID)
	})
	if err != nil {
		return api.Response{}, err
	}
	status, err := d.tunerStatus(r)
	return api.JSON(struct {
		Status     tunerStatusDTO `json:"status"`
		Replayed   bool           `json:"replayed"`
		Superseded bool           `json:"superseded"`
	}{status, replayed, superseded}), err
}

func (d *DVRCapture) disableTunerPolicy(r *api.Request) (api.Response, error) {
	input, err := shaped(r, true, []api.Field{{Name: "expectedRevision", Check: api.Integer(0, 1<<53-1)}})
	if err != nil {
		return api.Response{}, err
	}
	revision := int64(input.value("expectedRevision").(float64))
	outcome, superseded := "already-off", false
	err = writeTunerPolicy(r, func(w *api.Writing, p savedTunerPolicy) error {
		if revision == p.revision && p.state != "off" {
			if _, err := w.Exec(`UPDATE dvr_tuner_policy SET state='off',mode='share',actor_id=NULL,actor_account_id=NULL,
				revision=revision+1,message='',updated_at=? WHERE id=1`, w.Now()); err != nil {
				return err
			}
			if err := clearTunerReviews(w); err != nil {
				return err
			}
			outcome = "disabled"
			return writeTunerAudit(w, "disabled", p, p.visibility().Mode, p.lead, w.Profile.ID)
		}
		if revision != p.revision {
			row, err := firstRow(w, "SELECT revision FROM dvr_tuner_policy_audit WHERE kind='disabled' AND base_revision=? ORDER BY at DESC LIMIT 1", revision)
			if err != nil {
				return err
			}
			if row != nil {
				outcome, superseded = "replayed", p.revision != tunerRowInt(row, "revision")
				return nil
			}
			if p.state != "off" {
				return api.Fail(409, "The tuner policy changed since you loaded it. Review the current policy before turning it off.")
			}
		}
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	status, err := d.tunerStatus(r)
	return api.JSON(struct {
		Status     tunerStatusDTO `json:"status"`
		Outcome    string         `json:"outcome"`
		Superseded bool           `json:"superseded"`
	}{status, outcome, superseded}), err
}
