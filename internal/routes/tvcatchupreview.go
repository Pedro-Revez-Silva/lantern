package routes

import (
	"fmt"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

const catchupReviewMs = 600000
const catchupSourceChanged = "This channel’s catch-up declaration or source changed. Review it again."
const catchupGuideMissing = "Match this channel to the programme guide before turning on catch-up."

type catchupReviewDTO struct {
	ID       any      `json:"id"`
	Channel  any      `json:"channelId"`
	Revision string   `json:"revision"`
	Window   any      `json:"windowHours"`
	Expires  any      `json:"expiresAt"`
	State    string   `json:"state"`
	Facts    []string `json:"facts"`
	Decision any      `json:"decisionId"`
}

type catchupEventReason struct {
	Reason string `json:"reason"`
}
type catchupEventWindow struct {
	Window any `json:"windowHours"`
}

func recordCatchupEvent(w *api.Writing, kind string, channel, decision, review, actor, detail any) error {
	if detail == nil {
		detail = struct{}{}
	}
	payload, err := jsjson.Marshal(detail)
	if err != nil {
		return err
	}
	_, err = w.Exec("INSERT INTO tv_catchup_events VALUES (?,?,?,?,?,?,?,?)", newID(), channel, decision, review, kind, actor, string(payload), w.Now())
	return err
}

func catchupManagementResponse(status int, out any) api.Response {
	response := api.JSON(out)
	response.Status = status
	response.CacheControl = "private, no-store"
	return response
}

func (l *liveRoutes) catchupReviewResponse(r *api.Request, id string, status int, facts []string) (api.Response, error) {
	var out catchupReviewDTO
	err := r.ReadLive(func(s *api.Scope) error {
		if err := requireCatchupAdmin(s); err != nil {
			return err
		}
		row, err := firstRow(s, "SELECT * FROM tv_catchup_reviews WHERE id=?", id)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(404, catchupReviewMissing)
		}
		state := "pending"
		switch {
		case row["confirmed_at"].Truthy():
			state = "confirmed"
		case row["cancelled_at"].Truthy():
			state = "cancelled"
		case tunerRowInt(row, "expires_at") < s.Now():
			state = "expired"
		}
		if facts == nil {
			facts = []string{}
		}
		binding := tunerRowText(row, "binding")
		if !dvrRevision.MatchString(binding) {
			return api.ErrUnproven
		}
		out = catchupReviewDTO{row["id"].JS(), row["channel_id"].JS(), binding[:32], row["window_hours"].JS(),
			row["expires_at"].JS(), state, facts, row["decision_id"].JS()}
		return nil
	})
	return catchupManagementResponse(status, out), err
}

func catchupReviewFacts(row media.Row, candidate catchupCandidate, hours int) []string {
	plural := func(n int) string {
		if n == 1 {
			return ""
		}
		return "s"
	}
	mode := "full archive template"
	if candidate.template.Mode() == "append" {
		mode = "append to the channel address"
	}
	days := candidate.template.Days()
	return []string{
		fmt.Sprintf("Channel: %s (channel %s).", api.JSString(row["name"].JS()), api.JSString(row["number"].JS())),
		fmt.Sprintf("Declared mode: %s; declared window %d day%s.", mode, days, plural(days)),
		"Substitutions: " + strings.Join(candidate.template.Substitutions(), " ") + ".",
		fmt.Sprintf("Reviewed window: %d hour%s of finished guide airings.", hours, plural(hours)),
		"Only finished MPEG-TS HLS archives with an end marker play. Encrypted, fragmented-MP4, byte-range, low-latency and alternate-rendition archives are refused.",
		"Profiles with content limits play only airings with explicit, understood ratings whose provider media times stay inside the airing.",
		"Lantern cannot verify that the provider’s archive matches the guide. Unrestricted viewers see times as declared.",
		"The archive address stays on the server; it is bound to the current playlist, channel address and guide match.",
	}
}

func (l *liveRoutes) previewCatchupDecision(r *api.Request) (api.Response, error) {
	input, err := shaped(r, true, []api.Field{
		{Name: "channelId", Check: api.Text(api.Matches(catchupChannelID))},
		{Name: "revision", Check: api.Text(api.Matches(tunerPreviewID))},
		{Name: "windowHours", Check: api.Integer(1, 720)},
	})
	if err != nil {
		return api.Response{}, err
	}
	id, channel := newID(), input.text("channelId")
	hours := int(api.Number(input.value("windowHours")))
	var facts []string
	err = r.Write(func(w *api.Writing) error {
		if err := requireCatchupAdmin(&w.Scope); err != nil {
			return err
		}
		if l.catchupSetting().State != "reviewed" {
			return api.Fail(409, "Set LANTERN_IPTV_CATCHUP=reviewed on the server before reviewing catch-up.")
		}
		catalog, err := l.cachedCatchupManagementCatalog(w)
		if err != nil {
			return err
		}
		if catalog.revision == "" {
			return api.Fail(409, catchupReasons["source"])
		}
		row, err := firstRow(w, "SELECT * FROM tv_channels WHERE id=?", channel)
		if err != nil {
			return err
		}
		now := w.Now()
		candidate, err := l.reviewCatchupChannel(w, catalog, row, channel, now)
		if err != nil {
			return err
		}
		switch {
		case candidate.reason != "":
			return api.Fail(409, candidate.reason)
		case candidate.binding[:32] != input.text("revision"):
			return api.Fail(409, "This channel’s catch-up declaration or source changed. Reload and review it again.")
		case hours > candidate.template.Days()*24:
			return api.Fail(409, "Choose a window no longer than the channel declares.")
		case !row["present"].Truthy() || candidate.guide.status != "matched":
			return api.Fail(409, catchupGuideMissing)
		case !candidate.origin:
			return api.Fail(409, "Allow this channel’s archive host in the IPTV configuration first.")
		}
		facts = catchupReviewFacts(row, candidate, hours)
		if _, err := w.Exec("DELETE FROM tv_catchup_reviews WHERE confirmed_at IS NULL AND expires_at<?", now-86400000); err != nil {
			return err
		}
		var outstanding int
		if err := w.QueryRow("SELECT COUNT(*) FROM tv_catchup_reviews WHERE confirmed_at IS NULL AND cancelled_at IS NULL AND expires_at>?", now).Scan(&outstanding); err != nil {
			return err
		}
		if outstanding >= 100 {
			return api.Fail(429, "Too many catch-up reviews are open. Finish or cancel some first.")
		}
		_, err = w.Exec(`INSERT INTO tv_catchup_reviews (id,channel_id,binding,window_hours,actor_id,actor_account_id,created_at,expires_at)
			VALUES (?,?,?,?,?,?,?,?)`, id, channel, candidate.binding, hours, w.Profile.ID, w.Profile.AccountID, now, now+catchupReviewMs)
		if err != nil {
			return err
		}
		return recordCatchupEvent(w, "review", channel, nil, id, w.Profile.ID, catchupEventWindow{hours})
	})
	if err != nil {
		return api.Response{}, err
	}
	return l.catchupReviewResponse(r, id, 201, facts)
}

func (l *liveRoutes) changeCatchupReview(r *api.Request, id, action string) (api.Response, error) {
	err := r.Write(func(w *api.Writing) error {
		if err := requireCatchupAdmin(&w.Scope); err != nil {
			return err
		}
		review, err := firstRow(w, "SELECT * FROM tv_catchup_reviews WHERE id=?", id)
		if err != nil {
			return err
		}
		if review == nil {
			message := catchupReviewMissing
			if action == "confirm" {
				message += " Review the channel again."
			}
			return api.Fail(404, message)
		}
		if action == "confirm" {
			return l.confirmCatchupReview(w, review)
		}
		if review["confirmed_at"].Truthy() {
			return api.Fail(409, "This catch-up review was already confirmed.")
		}
		if review["cancelled_at"].Truthy() {
			return nil
		}
		if _, err := w.Exec("UPDATE tv_catchup_reviews SET cancelled_at=? WHERE id=?", w.Now(), id); err != nil {
			return err
		}
		return recordCatchupEvent(w, "cancelled", review["channel_id"].JS(), nil, id, w.Profile.ID, nil)
	})
	if err != nil {
		return api.Response{}, err
	}
	return l.catchupReviewResponse(r, id, 200, nil)
}

func (l *liveRoutes) confirmCatchupReview(w *api.Writing, review media.Row) error {
	switch {
	case review["confirmed_at"].Truthy():
		return nil
	case review["cancelled_at"].Truthy():
		return api.Fail(409, "This catch-up review was cancelled.")
	case tunerRowInt(review, "expires_at") < w.Now():
		return api.Fail(409, "This catch-up review expired. Review the channel again.")
	case !jsEqual(review["actor_id"], w.Profile.ID):
		return api.Fail(409, "Confirm this review from the profile that started it.")
	case l.catchupSetting().State != "reviewed":
		return api.Fail(409, "Set LANTERN_IPTV_CATCHUP=reviewed on the server before confirming catch-up.")
	}
	catalog, err := l.cachedCatchupManagementCatalog(w)
	if err != nil {
		return err
	}
	if catalog.revision == "" {
		return api.Fail(409, catchupReasons["source"])
	}
	channel, id := tunerRowText(review, "channel_id"), tunerRowText(review, "id")
	row, err := firstRow(w, "SELECT * FROM tv_channels WHERE id=?", channel)
	if err != nil {
		return err
	}
	now := w.Now()
	candidate, err := l.reviewCatchupChannel(w, catalog, row, channel, now)
	if err != nil {
		return err
	}
	if candidate.reason != "" || !jsEqual(review["binding"], candidate.binding) {
		return api.Fail(409, catchupSourceChanged)
	}
	if !row["present"].Truthy() || candidate.guide.status != "matched" {
		return api.Fail(409, catchupGuideMissing)
	}
	prior, err := scanRows(w, "SELECT id FROM tv_catchup_decisions WHERE channel_id=? AND state<>'disabled'", channel)
	if err != nil {
		return err
	}
	for _, old := range prior {
		id := old["id"].JS()
		if _, err := w.Exec("UPDATE tv_catchup_decisions SET state='disabled',reason='replaced',updated_at=? WHERE id=?", now, id); err != nil {
			return err
		}
		if err := recordCatchupEvent(w, "replaced", channel, id, nil, w.Profile.ID, nil); err != nil {
			return err
		}
	}
	decision, window := newID(), review["window_hours"].JS()
	if _, err := w.Exec("INSERT INTO tv_catchup_decisions VALUES (?,?,?,?,'active',NULL,?,?,?,?,?)",
		decision, channel, candidate.binding, window, w.Profile.ID, w.Profile.AccountID, id, now, now); err != nil {
		return err
	}
	if _, err := w.Exec("UPDATE tv_catchup_reviews SET confirmed_at=?,decision_id=? WHERE id=?", now, decision, id); err != nil {
		return err
	}
	return recordCatchupEvent(w, "confirmed", channel, decision, id, w.Profile.ID, catchupEventWindow{window})
}

type catchupDisabledDTO struct {
	OK       bool   `json:"ok"`
	Decision string `json:"decisionId"`
	State    string `json:"state"`
}

func (l *liveRoutes) disableCatchupDecision(r *api.Request, id string) (api.Response, error) {
	err := r.Write(func(w *api.Writing) error {
		if err := requireCatchupAdmin(&w.Scope); err != nil {
			return err
		}
		row, err := firstRow(w, "SELECT * FROM tv_catchup_decisions WHERE id=?", id)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(404, "This catch-up decision no longer exists.")
		}
		if jsEqual(row["state"], "disabled") {
			return nil
		}
		if _, err := w.Exec("UPDATE tv_catchup_decisions SET state='disabled',reason='operator',updated_at=? WHERE id=?", w.Now(), id); err != nil {
			return err
		}
		return recordCatchupEvent(w, "disabled", row["channel_id"].JS(), id, nil, w.Profile.ID, nil)
	})
	return catchupManagementResponse(200, catchupDisabledDTO{true, id, "disabled"}), err
}
