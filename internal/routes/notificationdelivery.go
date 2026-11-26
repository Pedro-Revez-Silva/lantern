package routes

import (
	"database/sql"
	"errors"
	"net/http"

	"lantern/internal/api"
	"lantern/internal/delivery"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
)

const (
	deliveryGroup          = "notification-delivery"
	deliveryUnsent         = "('queued','retry','sending','held')"
	deliveryProfileBacklog = 25
	deliveryGlobalBacklog  = 500
	deliveryProfilesPass   = 50
	deliveryScanPerProfile = 100
	deliverySendsPerPass   = 10
	deliveryTestsPerHour   = 5
	deliveryHistory        = 20
	messageDeliveryOff     = "Notification delivery is not available on this server."
	messageDeliveryOptIn   = "Turn on alerts for this profile first."
	messageDeliveryNode    = "Node owns notification delivery: LANTERN_NOTIFICATION_DELIVERY_OWNER is not lanternd"
	outcomeTurnedOff       = "Alerts were turned off for this profile."
	outcomeProfileGone     = "This profile is no longer available."
	messageProfileDisabled = "This profile or household was disabled. Turn alerts on again to resume."
	outcomeHeldDestination = "The server’s delivery destination changed. Review before sending."
	outcomeHeldOutside     = "Held by lanternd: it cannot check this destination address exactly as Node does. Write the address in ASCII (xn-- form for international host names)."
)

var deliveryTables = []store.Table{
	{Name: "notification_delivery_profiles", Columns: []string{"profile_id", "enabled", "notification_cursor", "event_watermark", "opted_in_at", "scanned_at", "revision", "message", "updated_at"}},
	{Name: "notification_deliveries", Columns: []string{"id", "profile_id", "notification_id", "kind", "source_key", "state", "fingerprint", "attempts", "next_at", "lease_owner", "lease_until", "occurred_at", "created_at", "updated_at", "outcome"}},
	{Name: "notifications", Columns: []string{"id", "profile_id", "title_id", "event_key", "kind", "read_at"}},
	{Name: "request_events", Columns: []string{"id"}},
	{Name: "settings", Columns: []string{"key", "value"}},
	{Name: "titles", Columns: []string{"id", "age_rating"}},
}

var deliveryFamily = rateFamily{Bucket: "notification-delivery:", Limit: 20, Group: deliveryGroup, Members: []familyMember{
	{Node: "http.ts: if (method !== 'GET') rateLimit(`notification-delivery:${device}`, 20) / if (path === 'notification-delivery' || path.startsWith('notification-delivery/')) {",
		Routes:  []string{"POST notification-delivery/opt-in", "POST notification-delivery/opt-out", "POST notification-delivery/test", "POST notification-delivery/held/send", "POST notification-delivery/held/discard"},
		Counted: []string{"POST notification-delivery", "POST notification-delivery/...rest", "DELETE notification-delivery", "DELETE notification-delivery/...rest", "PATCH notification-delivery", "PATCH notification-delivery/...rest", "HEAD notification-delivery", "HEAD notification-delivery/...rest"}},
}}

var deliveryWake = make(chan struct{}, 1)

func wakeDelivery() {
	activeDelivery.Lock()
	worker := activeDelivery.worker
	activeDelivery.Unlock()
	if worker != nil {
		worker.Wake()
	}
}

type deliveryRoutes struct {
	config delivery.Config
	media  media.Options
}

func deliveryWithheld(env nodeenv.Options) string {
	if !env.Notification.LanterndOwns() {
		return messageDeliveryNode
	}
	return catalogueWithheld(env)
}

func (d deliveryRoutes) routes(env nodeenv.Options) []api.Route {
	withheld := deliveryWithheld(env)
	route := func(method, path string, handle api.Handler) api.Route {
		return api.Route{Group: deliveryGroup, Method: method, Path: path, Tables: deliveryTables, Withheld: withheld, Handle: handle}
	}
	routes := []api.Route{
		route(http.MethodGet, "notification-delivery", d.status),
		route(http.MethodPost, "notification-delivery/opt-in", d.change(d.optIn, false)),
		route(http.MethodPost, "notification-delivery/opt-out", d.change(d.optOut, false)),
		route(http.MethodPost, "notification-delivery/test", d.change(d.queueTest, true)),
		route(http.MethodPost, "notification-delivery/held/send", d.change(d.sendHeld, true)),
		route(http.MethodPost, "notification-delivery/held/discard", d.change(d.discardHeld, false)),
	}
	for _, method := range []string{http.MethodPost, http.MethodDelete, http.MethodPatch, http.MethodHead} {
		for _, path := range []string{"notification-delivery", "notification-delivery/...rest"} {
			routes = append(routes, api.Route{Group: deliveryGroup, Method: method, Path: path, Tables: deliveryTables, Withheld: withheld,
				Count: deliveryFamily.count(func(r *api.Request) string { return r.Device })})
		}
	}
	return routes
}

type deliveryCounts struct {
	Pending   float64 `json:"pending"`
	Held      float64 `json:"held"`
	Delivered float64 `json:"delivered"`
	Failed    float64 `json:"failed"`
	Cancelled float64 `json:"cancelled"`
}

type deliveryEntry struct {
	ID        any `json:"id"`
	Kind      any `json:"kind"`
	State     any `json:"state"`
	Attempts  any `json:"attempts"`
	CreatedAt any `json:"createdAt"`
	UpdatedAt any `json:"updatedAt"`
	NextAt    any `json:"nextAt"`
	Outcome   any `json:"outcome"`
}

type deliveryStatus struct {
	Server          string          `json:"server"`
	Label           any             `json:"label"`
	IncludesAppLink bool            `json:"includesAppLink"`
	Problem         any             `json:"problem"`
	Eligible        bool            `json:"eligible"`
	OptedIn         bool            `json:"optedIn"`
	OptedInAt       any             `json:"optedInAt"`
	Message         any             `json:"message"`
	Counts          deliveryCounts  `json:"counts"`
	History         []deliveryEntry `json:"history"`
}

type preferenceRow struct {
	found                                                    bool
	enabled, cursor, watermark, optedInAt, revision, message store.Value
}

func deliveryPreference(s *api.Scope, profileID string) (preferenceRow, error) {
	var p preferenceRow
	err := s.QueryRow("SELECT enabled,notification_cursor,event_watermark,opted_in_at,revision,message FROM notification_delivery_profiles WHERE profile_id=?", profileID).
		Scan(&p.enabled, &p.cursor, &p.watermark, &p.optedInAt, &p.revision, &p.message)
	if errors.Is(err, sql.ErrNoRows) {
		return preferenceRow{}, nil
	}
	p.found = err == nil
	return p, err
}

func deliveryStatusOf(s *api.Scope, config delivery.Config) (deliveryStatus, error) {
	pref, err := deliveryPreference(s, s.Profile.ID)
	if err != nil {
		return deliveryStatus{}, err
	}
	status := deliveryStatus{Server: config.State, Message: "", History: []deliveryEntry{}}
	if config.Ready() {
		status.Label = config.Label
		status.IncludesAppLink = config.Link != nil
	}
	if config.State == delivery.StateUnusable {
		admin, err := administrator(s)
		if err != nil {
			return deliveryStatus{}, err
		}
		if admin {
			status.Problem = config.Problem
		}
	}
	_, live, err := s.LiveProfile(s.Profile.ID)
	if err != nil {
		return deliveryStatus{}, err
	}
	status.Eligible = live
	if pref.found {
		status.OptedIn = pref.enabled.Truthy()
		if status.OptedIn {
			status.OptedInAt = pref.optedInAt.JS()
		}
		status.Message = pref.message.JS()
	}
	counts, err := scanAll(s, "SELECT state,COUNT(*) n FROM notification_deliveries WHERE profile_id=? GROUP BY state", s.Profile.ID)
	if err != nil {
		return deliveryStatus{}, err
	}
	for _, row := range counts {
		n := api.Number(row["n"].JS())
		switch row["state"].JS() {
		case "queued", "retry", "sending":
			status.Counts.Pending += n
		case "held":
			status.Counts.Held += n
		case "delivered":
			status.Counts.Delivered += n
		case "dead":
			status.Counts.Failed += n
		default:
			status.Counts.Cancelled += n
		}
	}
	history, err := scanAll(s, "SELECT * FROM notification_deliveries WHERE profile_id=? ORDER BY created_at DESC,rowid DESC LIMIT ?", s.Profile.ID, deliveryHistory)
	if err != nil {
		return deliveryStatus{}, err
	}
	for _, r := range history {
		entry := deliveryEntry{ID: r["id"].JS(), Kind: r["kind"].JS(), State: r["state"].JS(), Attempts: r["attempts"].JS(), CreatedAt: r["created_at"].JS(), UpdatedAt: r["updated_at"].JS(), Outcome: r["outcome"].JS()}
		if state := r["state"].JS(); state == any("queued") || state == any("retry") {
			entry.NextAt = r["next_at"].JS()
		}
		status.History = append(status.History, entry)
	}
	return status, nil
}

func (d deliveryRoutes) status(r *api.Request) (api.Response, error) {
	var out deliveryStatus
	err := r.Read(func(s *api.Scope) error {
		var err error
		out, err = deliveryStatusOf(s, d.config)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(out), nil
}

func (d deliveryRoutes) change(apply func(*api.Request) error, wake bool) api.Handler {
	return func(r *api.Request) (api.Response, error) {
		if err := deliveryFamily.hit(r, r.Device); err != nil {
			return api.Response{}, err
		}
		if _, err := shaped(r, true, nil); err != nil {
			return api.Response{}, err
		}
		if err := apply(r); err != nil {
			return api.Response{}, err
		}
		if wake {
			wakeDelivery()
		}
		var out deliveryStatus
		err := r.Write(func(w *api.Writing) error {
			var err error
			out, err = deliveryStatusOf(&w.Scope, d.config)
			return err
		})
		if err != nil {
			return api.Response{}, err
		}
		return api.JSON(out), nil
	}
}

func (d deliveryRoutes) notReady() error {
	if d.config.Outside {
		return api.Fail(409, delivery.MessageOutsideSubset)
	}
	return api.Fail(409, messageDeliveryOff)
}

func cancelUnsent(w *api.Writing, where string, outcome string, now int64, args ...any) error {
	_, err := w.Exec("UPDATE notification_deliveries SET state='cancelled',lease_owner=NULL,lease_until=0,outcome=?,updated_at=? WHERE state IN ('queued','retry','held') AND "+where,
		append([]any{outcome, now}, args...)...)
	return err
}

func optOutProfile(w *api.Writing, profileID, message, outcome string, now int64) error {
	if _, err := w.Exec("UPDATE notification_delivery_profiles SET enabled=0,revision=revision+1,message=?,updated_at=? WHERE profile_id=?", message, now, profileID); err != nil {
		return err
	}
	return cancelUnsent(w, "profile_id=?", outcome, now, profileID)
}

func materializeQuietly(r interface {
	Write(func(*api.Writing) error) error
}, media media.Options) {
	_ = r.Write(func(w *api.Writing) error { return materialize(w, media) })
}

func baselineValues(w *api.Writing, profileID string) (any, any, error) {
	var cursor, watermark store.Value
	if err := w.QueryRow("SELECT MAX(rowid) n FROM notifications WHERE profile_id=?", profileID).Scan(&cursor); err != nil {
		return nil, nil, err
	}
	if err := w.QueryRow("SELECT MAX(rowid) n FROM request_events").Scan(&watermark); err != nil {
		return nil, nil, err
	}
	orZero := func(v store.Value) any {
		if v.IsNull() {
			return float64(0)
		}
		return v.JS()
	}
	return orZero(cursor), orZero(watermark), nil
}

func (d deliveryRoutes) optIn(r *api.Request) error {
	if !d.config.Ready() {
		return d.notReady()
	}
	enabled := false
	err := r.Write(func(w *api.Writing) error {
		if _, live, err := w.LiveProfile(w.Profile.ID); err != nil || !live {
			if err == nil {
				err = api.Fail(403, "This profile cannot send alerts.")
			}
			return err
		}
		pref, err := deliveryPreference(&w.Scope, w.Profile.ID)
		enabled = pref.found && pref.enabled.Truthy()
		return err
	})
	if err != nil || enabled {
		return err
	}
	materializeQuietly(r, d.media)
	return r.Write(func(w *api.Writing) error {
		cursor, watermark, err := baselineValues(w, w.Profile.ID)
		if err != nil {
			return err
		}
		now := w.Now()
		_, err = w.Exec(`INSERT INTO notification_delivery_profiles (profile_id,enabled,notification_cursor,event_watermark,opted_in_at,message,updated_at) VALUES (?,1,?,?,?,'',?)
     ON CONFLICT(profile_id) DO UPDATE SET enabled=1,notification_cursor=excluded.notification_cursor,event_watermark=excluded.event_watermark,
     opted_in_at=excluded.opted_in_at,message='',revision=revision+1,updated_at=excluded.updated_at`, w.Profile.ID, cursor, watermark, now, now)
		return err
	})
}

func (d deliveryRoutes) optOut(r *api.Request) error {
	return r.Write(func(w *api.Writing) error {
		pref, err := deliveryPreference(&w.Scope, w.Profile.ID)
		if err != nil || !pref.found {
			return err
		}
		return optOutProfile(w, w.Profile.ID, "", outcomeTurnedOff, w.Now())
	})
}

func liveAndOptedIn(w *api.Writing) error {
	_, live, err := w.LiveProfile(w.Profile.ID)
	if err != nil {
		return err
	}
	pref, err := deliveryPreference(&w.Scope, w.Profile.ID)
	if err != nil {
		return err
	}
	if !live || !pref.found || !pref.enabled.Truthy() {
		return api.Fail(409, messageDeliveryOptIn)
	}
	return nil
}

func (d deliveryRoutes) queueTest(r *api.Request) error {
	if !d.config.Ready() {
		return d.notReady()
	}
	return r.Write(func(w *api.Writing) error {
		if err := liveAndOptedIn(w); err != nil {
			return err
		}
		waiting, err := scanAll(&w.Scope, "SELECT 1 FROM notification_deliveries WHERE profile_id=? AND kind='test' AND state IN "+deliveryUnsent+" LIMIT 1", w.Profile.ID)
		if err != nil {
			return err
		}
		if len(waiting) > 0 {
			return api.Fail(409, "A test alert is already waiting to be sent.")
		}
		now := w.Now()
		var recent store.Value
		if err := w.QueryRow("SELECT COUNT(*) n FROM notification_deliveries WHERE profile_id=? AND kind='test' AND created_at>?", w.Profile.ID, now-3600000).Scan(&recent); err != nil {
			return err
		}
		if api.Number(recent.JS()) >= deliveryTestsPerHour {
			return api.Fail(429, "This profile has sent several test alerts recently. Try again later.")
		}
		_, err = w.Exec("INSERT INTO notification_deliveries (id,profile_id,notification_id,kind,source_key,state,fingerprint,next_at,occurred_at,created_at,updated_at,outcome) VALUES (?,?,NULL,'test',?,'queued',?,?,?,?,?,'Waiting to send.')",
			newID(), w.Profile.ID, "test:"+newID(), d.config.Fingerprint, now, now, now, now)
		return err
	})
}

func (d deliveryRoutes) sendHeld(r *api.Request) error {
	if !d.config.Ready() {
		return d.notReady()
	}
	return r.Write(func(w *api.Writing) error {
		if err := liveAndOptedIn(w); err != nil {
			return err
		}
		now := w.Now()
		_, err := w.Exec("UPDATE notification_deliveries SET state='queued',fingerprint=?,attempts=0,next_at=?,outcome='Approved for the current destination.',updated_at=? WHERE profile_id=? AND state='held'",
			d.config.Fingerprint, now, now, w.Profile.ID)
		return err
	})
}

func (d deliveryRoutes) discardHeld(r *api.Request) error {
	return r.Write(func(w *api.Writing) error {
		return cancelUnsent(w, "profile_id=? AND state='held'", "Discarded after the destination changed.", w.Now(), w.Profile.ID)
	})
}
