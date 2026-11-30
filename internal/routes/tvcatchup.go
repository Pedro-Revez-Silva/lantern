package routes

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync/atomic"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/livetv"
	"lantern/internal/media"
	"lantern/internal/store"
)

const (
	catchupEnded       = "This catch-up session has ended. Choose the programme again."
	catchupOtherViewer = "This catch-up session belongs to another viewer."
	catchupLimited     = "This past programme is unavailable on profiles with content limits."
	catchupUnavailable = "This programme is not available for catch-up."
)

var catchupReasons = map[string]string{
	"off":         "Catch-up is not turned on for this server.",
	"invalid":     "Catch-up is unavailable because of a server setting. Ask the server owner to check it.",
	"unsupported": "Catch-up is not available for this channel.",
	"unreviewed":  "Catch-up for this channel has not been turned on by the server owner.",
	"paused":      "Catch-up for this channel is paused. The server owner must review it again before it can be used.",
	"stale":       "This channel’s source or guide changed since catch-up was reviewed. The server owner must review it again.",
	"guide":       "Catch-up needs this channel’s programme guide, which is not available right now.",
	"source":      "Refresh the current IPTV source before using catch-up.",
}

var catchupChannelID = regexp.MustCompile(`^(?:tv|demo)-[a-z0-9-]{1,40}$`)
var catchupCursorBody = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

var catchupTables = append(append([]store.Table{}, tvGuideTables...),
	store.Table{Name: "tv_catchup_decisions", Columns: []string{"id", "channel_id", "binding", "window_hours", "state", "actor_id", "actor_account_id", "created_at", "updated_at"}},
	store.Table{Name: "tv_catchup_events", Columns: []string{"id", "channel_id", "decision_id", "review_id", "kind", "actor_id", "detail", "at"}},
	store.Table{Name: "tv_programme_declared_ends", Columns: []string{"programme_id", "declared_end"}},
)

type catchupStatus struct {
	Protocol    int     `json:"protocol"`
	Available   bool    `json:"available"`
	Reason      *string `json:"reason"`
	Message     *string `json:"message"`
	WindowHours int64   `json:"windowHours"`
}

func catchupRefusal(reason string) catchupStatus {
	message := catchupReasons[reason]
	return catchupStatus{Protocol: 1, Reason: &reason, Message: &message}
}

type catchupState struct {
	catchupStatus
	binding, source  string
	template         livetv.CatchupTemplate
	decision, paused string
}

type catchupCatalog struct {
	live, catchup string
	item          tvLoadedChannel
	hint          livetv.CatchupHint
	hasHint       bool
}

func liveSetting(q recordingQueries, key string) (string, error) {
	row, err := firstRow(q, "SELECT value FROM settings WHERE key=?", key)
	value, _ := row["value"].Text()
	return value, err
}

func (l *liveRoutes) catchupCatalogFor(r *api.Request, channel string) (catchupCatalog, error) {
	if err := l.checkOwner(); err != nil {
		return catchupCatalog{}, err
	}
	if l.catalog.publishesGuide {
		if err := l.catalog.refresh(r.Context(), false, r.Write); err != nil {
			return catchupCatalog{}, liveReadError(err)
		}
	}
	var out catchupCatalog
	err := r.Read(func(s *api.Scope) error {
		var err error
		out.live, err = liveCatalogRevision(s)
		if err != nil {
			return err
		}
		out.catchup, err = liveSetting(s, tvCatchupRevisionKey)
		return err
	})
	if err != nil || out.catchup == "" || jsstring.Trim(l.env.tv.Catchup) != "reviewed" {
		return out, err
	}
	catalog := l.catalog.recoverCatalog(r.Context(), out.live, out.catchup)
	out.item = catalog.channels[channel]
	out.hint, out.hasHint = catalog.catchups[channel]
	return out, nil
}

func catchupChannel(s *api.Scope, env recordingEnv, id string) (media.Row, any, error) {
	m := tvGuideModel{
		tvGuideSnapshot: tvGuideSnapshot{Demo: s.DemoFlag() != 0, Configured: env.tv.Playlist != ""},
		queries:         env, scope: s,
	}
	row, err := firstRow(s, "SELECT * FROM tv_channels WHERE id=? AND present=1", id)
	if err != nil {
		return nil, nil, err
	}
	age, visible, err := m.visible(row)
	if err != nil {
		return nil, nil, err
	}
	if !visible {
		return nil, nil, api.Fail(404, liveChannelGone)
	}
	return row, age, nil
}

func catchupDecision(q recordingQueries, channel string) (media.Row, error) {
	return firstRow(q, "SELECT * FROM tv_catchup_decisions WHERE channel_id=? AND state<>'disabled' ORDER BY created_at DESC,rowid DESC LIMIT 1", channel)
}

func catchupActor(q recordingQueries, decision media.Row) (bool, error) {
	if decision["actor_account_id"].JS() == "demo-household" {
		return false, nil
	}
	row, err := firstRow(q, `SELECT a.is_admin,a.disabled account_disabled,a.age_limit account_age_limit,
		p.is_manager,p.disabled,p.age_limit FROM accounts a JOIN profiles p ON p.account_id=a.id WHERE a.id=? AND p.id=?`,
		decision["actor_account_id"].JS(), decision["actor_id"].JS())
	if err != nil {
		return false, err
	}
	return row != nil && row["is_admin"].Truthy() && !row["account_disabled"].Truthy() && row["is_manager"].Truthy() &&
		!row["disabled"].Truthy() && row["account_age_limit"].IsNull() && row["age_limit"].IsNull(), nil
}

func hashCatchup(value any) string {
	encoded, err := jsjson.Marshal(value)
	if err != nil {
		panic(err)
	}
	return digestText(string(encoded))
}

func (l *liveRoutes) catchupSource(item tvLoadedChannel) string {
	suffix := ""
	raw := l.env.tv.VideoMode
	switch jsstring.Trim(raw) {
	case "", "adaptive":
	case "copy":
		suffix = ":video-mode=copy"
	default:
		suffix = ":video-mode=invalid-" + digestText(raw)
	}
	if group := l.viewers.policy.Group(item.URL).ID; group != "" {
		suffix += ":tuner-group=" + group
	}
	return digestText(l.catalog.signature + ":" + item.URL.String() + suffix)
}

func (l *liveRoutes) evaluateCatchup(s *api.Scope, channel media.Row, catalog catchupCatalog) (catchupState, error) {
	status := func(reason string) catchupState { return catchupState{catchupStatus: catchupRefusal(reason)} }
	switch jsstring.Trim(l.env.tv.Catchup) {
	case "", "off":
		return status("off"), nil
	case "reviewed":
	default:
		return status("invalid"), nil
	}
	if catalog.live == "" || catalog.catchup == "" || catalog.item.URL == nil && !channel["sample"].Truthy() {
		return status("source"), nil
	}
	if l.viewers.policyErr != nil {
		return status("invalid"), nil
	}
	live, err := liveCatalogRevision(s)
	if err != nil {
		return catchupState{}, err
	}
	hints, err := liveSetting(s, tvCatchupRevisionKey)
	if err != nil {
		return catchupState{}, err
	}
	if live != catalog.live || hints != catalog.catchup {
		return status("source"), nil
	}
	id, _ := channel["id"].Text()
	decision, err := catchupDecision(s, id)
	if err != nil {
		return catchupState{}, err
	}
	unsupported := func() catchupState {
		if decision != nil {
			return status("stale")
		}
		return status("unsupported")
	}
	_, selected := l.catalog.selection.entries[id]
	if !catalog.hasHint || channel["sample"].Truthy() || selected || l.catalog.selection.problem != "" {
		return unsupported(), nil
	}
	template, ok := livetv.ParseCatchup(catalog.hint, catalog.item.URL.String())
	if !ok {
		return unsupported(), nil
	}
	if decision == nil {
		return status("unreviewed"), nil
	}
	decisionID, ok := decision["id"].Text()
	if !ok {
		return catchupState{}, api.ErrUnproven
	}
	switch decision["state"].JS() {
	case "active":
		eligible, err := catchupActor(s, decision)
		if err != nil {
			return catchupState{}, err
		}
		if !eligible {
			paused := status("paused")
			paused.paused = decisionID
			return paused, nil
		}
	case "paused":
		return status("paused"), nil
	default:
		return catchupState{}, api.ErrUnproven
	}
	guide, err := l.env.tvGuideState(s, channel, "")
	if err != nil {
		return catchupState{}, err
	}
	source := l.catchupSource(catalog.item)
	binding := hashCatchup([]any{"tv-catchup-v1", id, source, template.Binding(), l.env.guideKey, guide.mode, guide.id})
	if decision["binding"].JS() != binding {
		return status("stale"), nil
	}
	if guide.status != "matched" {
		return status("guide"), nil
	}
	windowValue, ok := number(decision["window_hours"])
	window := int64(windowValue)
	if !ok || window < 1 || window > 720 || float64(window) != windowValue {
		return catchupState{}, api.ErrUnproven
	}
	return catchupState{
		catchupStatus: catchupStatus{Protocol: 1, Available: true, WindowHours: window},
		binding:       binding, template: template, decision: decisionID, source: source,
	}, nil
}

func pauseCatchup(r *api.Request, channel, id string) error {
	if id == "" {
		return nil
	}
	return r.Write(func(w *api.Writing) error {
		decision, err := catchupDecision(w, channel)
		if err != nil || decision["id"].JS() != id || decision["state"].JS() != "active" {
			return err
		}
		eligible, err := catchupActor(w, decision)
		if err != nil || eligible {
			return err
		}
		now := w.Now()
		_, err = w.Exec("UPDATE tv_catchup_decisions SET state='paused',reason='actor',updated_at=? WHERE id=?", now, id)
		if err != nil {
			return err
		}
		_, err = w.Exec("INSERT INTO tv_catchup_events VALUES (?,?,?,NULL,'paused',NULL,?,?)",
			newID(), channel, id, `{"reason":"actor"}`, now)
		return err
	})
}

const catchupProgrammesSQL = `SELECT p.*,r.ratings,e.evidence episode_evidence,d.declared_end FROM tv_programmes p
	LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id
	LEFT JOIN tv_programme_episode_evidence e ON e.programme_id=p.id
	LEFT JOIN tv_programme_declared_ends d ON d.programme_id=p.id WHERE p.channel_id=?`

func catchupEvidence(row media.Row) string {
	return hashCatchup([]any{
		row["id"].JS(), row["channel_id"].JS(), row["title"].JS(), row["starts_at"].JS(), row["ends_at"].JS(),
		row["declared_end"].JS(), row["ratings"].JS(),
	})
}

type catchupInterval struct{ start, end int64 }

func catchupTimes(row media.Row, now, window int64) (catchupInterval, bool, error) {
	startAt, _ := row["starts_at"].Text()
	endAt, _ := row["ends_at"].Text()
	if !jsdate.Known(startAt) || endAt != "" && !jsdate.Known(endAt) {
		return catchupInterval{}, false, api.ErrUnproven
	}
	start, startOK := jsdate.Parse(startAt)
	end, endOK := jsdate.Parse(endAt)
	if !startOK || !endOK || math.IsNaN(start) || math.IsNaN(end) ||
		end <= start || end > float64(now) || end-start > livetv.MaxCatchupProgrammeMS ||
		start < float64(now-window*3600000) {
		return catchupInterval{}, false, nil
	}
	return catchupInterval{int64(start), int64(end)}, true, nil
}

func (l *liveRoutes) catchupAccess(s *api.Scope, channel, programme media.Row, floor any) (bool, error) {
	if s.Profile.AgeLimit == nil {
		return true, nil
	}
	limit := api.Number(s.Profile.AgeLimit)
	if floor == nil || api.Number(floor) > limit {
		return false, nil
	}
	ratings, err := tvProgrammeRatings(programme)
	if errors.Is(err, api.ErrUnproven) || len(ratings) == 0 {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	age, err := l.env.tvProgrammeAge(s, floor, ratings)
	if err != nil || age == nil || api.Number(age) > limit {
		return false, err
	}
	if programme["ends_at"].IsNull() || programme["declared_end"].JS() != programme["ends_at"].JS() {
		return false, nil
	}
	conflict, err := firstRow(s, `SELECT 1 FROM tv_programmes WHERE channel_id=? AND id<>? AND starts_at<?
		AND (ends_at IS NULL OR ends_at>?) LIMIT 1`, channel["id"].JS(), programme["id"].JS(), programme["ends_at"].JS(), programme["starts_at"].JS())
	return conflict == nil, err
}

type catchupProgramme struct {
	tvProgrammeDTO
	Playable bool    `json:"playable"`
	Message  *string `json:"message"`
}

type catchupPage struct {
	Protocol   int                `json:"protocol"`
	Channel    string             `json:"channelId"`
	Status     catchupStatus      `json:"status"`
	ServerTime string             `json:"serverTime"`
	Programmes []catchupProgramme `json:"programmes"`
	Next       *string            `json:"next"`
}

type catchupCursor struct {
	Version   int    `json:"v"`
	Start     string `json:"s"`
	Programme string `json:"p"`
	Binding   string `json:"b"`
	Profile   string `json:"u"`
}

func (l *liveRoutes) catchupMAC(body string) string {
	hash := hmac.New(sha256.New, l.catchupKey[:])
	hash.Write([]byte("catchup-cursor:" + body))
	return base64.RawURLEncoding.EncodeToString(hash.Sum(nil))[:22]
}

func (l *liveRoutes) decodeCatchupCursor(raw, binding, profile string) (catchupCursor, error) {
	var cursor catchupCursor
	invalid := api.Fail(400, "This past programme page is invalid. Load the list again.")
	body, mac, ok := strings.Cut(raw, ".")
	if !ok || len(raw) > 1024 || !catchupCursorBody.MatchString(body) || !hmac.Equal([]byte(mac), []byte(l.catchupMAC(body))) {
		return cursor, invalid
	}
	data, err := base64.RawURLEncoding.DecodeString(body)
	if err != nil || json.Unmarshal(data, &cursor) != nil || cursor.Version != 1 || jsstring.Length(cursor.Programme) > 200 {
		return cursor, invalid
	}
	at, known := jsdate.Parse(cursor.Start)
	if !known || math.IsNaN(at) {
		return cursor, invalid
	}
	if cursor.Binding != binding[:32] || cursor.Profile != profile {
		return cursor, api.Fail(409, "The past programme list changed. Load it again.")
	}
	return cursor, nil
}

func catchupJSON(body any) api.Response {
	reply := api.JSON(body)
	reply.CacheControl = liveCacheControl
	return reply
}

func (l *liveRoutes) listCatchup(r *api.Request) (api.Response, error) {
	channel := r.Param("channel")
	if !catchupChannelID.MatchString(channel) {
		return api.Response{}, api.Fail(404, "Unknown catch-up endpoint.")
	}
	for _, pair := range r.SearchPairs() {
		switch pair[0] {
		case "cursor", "limit", "profile":
		default:
			return api.Response{}, api.Fail(400, "Unknown catch-up list option.")
		}
	}
	catalog, err := l.catchupCatalogFor(r, channel)
	if err != nil {
		return api.Response{}, err
	}
	page := catchupPage{Protocol: 1, Channel: channel, Programmes: []catchupProgramme{}}
	var pendingPause string
	err = r.Read(func(s *api.Scope) error {
		row, floor, err := catchupChannel(s, l.env, channel)
		if err != nil {
			return err
		}
		state, err := l.evaluateCatchup(s, row, catalog)
		if err != nil {
			return err
		}
		page.Status, pendingPause = state.catchupStatus, state.paused
		page.ServerTime, err = jsdate.ISOString(float64(s.Now()))
		if err != nil || !state.Available || row["sample"].Truthy() {
			return err
		}
		return l.fillCatchupPage(r, s, &page, row, floor, state)
	})
	if err != nil {
		return api.Response{}, err
	}
	if err := pauseCatchup(r, channel, pendingPause); err != nil {
		return api.Response{}, err
	}
	return catchupJSON(page), nil
}

func (l *liveRoutes) fillCatchupPage(r *api.Request, s *api.Scope, page *catchupPage, channel media.Row, floor any, state catchupState) error {
	limitText, _ := r.SearchParam("limit")
	requested := api.Number(limitText)
	if requested == 0 || math.IsNaN(requested) {
		requested = 20
	}
	requested = min(50, max(1, requested))
	if requested != math.Trunc(requested) {
		return api.ErrUnproven
	}
	limit := int(requested)
	oldest, err := jsdate.ISOString(float64(s.Now() - state.WindowHours*3600000))
	if err != nil {
		return err
	}
	query := catchupProgrammesSQL + " AND p.ends_at IS NOT NULL AND p.ends_at<=? AND p.starts_at>=?"
	args := []any{page.Channel, page.ServerTime, oldest}
	if raw, _ := r.SearchParam("cursor"); raw != "" {
		cursor, err := l.decodeCatchupCursor(raw, state.binding, s.Profile.ID)
		if err != nil {
			return err
		}
		query += " AND (p.starts_at<? OR (p.starts_at=? AND p.id<?))"
		args = append(args, cursor.Start, cursor.Start, cursor.Programme)
	}
	query += " ORDER BY p.starts_at DESC,p.id DESC LIMIT ?"
	rows, err := scanRows(s, query, append(args, limit+1)...)
	if err != nil {
		return err
	}
	model := tvGuideModel{queries: l.env}
	unrestricted := *s
	unrestricted.Profile.AgeLimit = nil
	model.scope = &unrestricted
	for _, row := range rows[:min(limit, len(rows))] {
		if _, eligible, err := catchupTimes(row, s.Now(), state.WindowHours); err != nil || !eligible {
			if err != nil {
				return err
			}
			continue
		}
		dto, err := model.storedProgramme(row, floor)
		if err != nil {
			return err
		}
		allowed, err := l.catchupAccess(s, channel, row, floor)
		if err != nil {
			return err
		}
		programme := catchupProgramme{tvProgrammeDTO: dto, Playable: allowed}
		if !allowed {
			restricted := tvGuideModel{scope: s}.classify(dto, nil)
			programme.tvProgrammeDTO = restricted
			message := catchupLimited
			programme.Message = &message
		}
		page.Programmes = append(page.Programmes, programme)
	}
	if len(rows) > limit {
		last := rows[limit-1]
		cursor := catchupCursor{Version: 1, Start: api.JSString(last["starts_at"].JS()), Programme: api.JSString(last["id"].JS()),
			Binding: state.binding[:32], Profile: s.Profile.ID}
		data, err := jsjson.Marshal(cursor)
		if err != nil {
			return err
		}
		body := base64.RawURLEncoding.EncodeToString(data)
		next := body + "." + l.catchupMAC(body)
		page.Next = &next
	}
	return nil
}

type catchupAttempt struct {
	catalog                                                 catchupCatalog
	channel, programme, evidence, binding, decision, source string
	interval                                                catchupInterval
	cap                                                     *int
	limited                                                 bool
	archive                                                 catchupArchive
	ready                                                   atomic.Bool
}

func (a *catchupAttempt) markReady()    { a.ready.Store(true) }
func (a *catchupAttempt) isReady() bool { return a.ready.Load() }

type catchupLeaseDTO struct {
	Protocol  int     `json:"protocol"`
	ID        string  `json:"id"`
	Channel   string  `json:"channelId"`
	Programme string  `json:"programmeId"`
	Profile   string  `json:"profileId"`
	Start     string  `json:"start"`
	End       string  `json:"end"`
	Duration  float64 `json:"duration"`
	StreamURL string  `json:"streamUrl"`
	Lease     int     `json:"leaseSeconds"`
	Heartbeat int     `json:"heartbeatSeconds"`
	Alignment string  `json:"alignment"`
	Cap       *int    `json:"qualityCap"`
}

func (a *catchupAttempt) lease(session *liveSession) api.Response {
	start, _ := jsdate.ISOString(float64(a.interval.start))
	end, _ := jsdate.ISOString(float64(a.interval.end))
	return catchupJSON(catchupLeaseDTO{
		Protocol: 1, ID: session.id, Channel: a.channel, Programme: a.programme, Profile: session.profile, Start: start, End: end,
		Duration: math.Floor(a.archive.duration*1000+0.5) / 1000, StreamURL: catchupURL(session), Lease: 45, Heartbeat: 15, Alignment: a.archive.alignment, Cap: a.cap,
	})
}

func catchupURL(s *liveSession) string {
	return "/api/tv/catchup/stream/" + s.id + "?profile=" + url.QueryEscape(s.profile)
}

func (l *liveRoutes) prepareCatchup(r *api.Request, channel, programme string, cap *int) (*catchupAttempt, liveSource, error) {
	catalog, err := l.catchupCatalogFor(r, channel)
	if err != nil {
		return nil, liveSource{}, err
	}
	attempt := &catchupAttempt{catalog: catalog, channel: channel, programme: programme, cap: cap}
	var address, pendingPause string
	err = r.Read(func(s *api.Scope) error {
		row, floor, err := catchupChannel(s, l.env, channel)
		if err != nil {
			return err
		}
		if row["sample"].Truthy() {
			return api.Fail(409, catchupReasons["unsupported"])
		}
		state, err := l.evaluateCatchup(s, row, catalog)
		if err != nil {
			return err
		}
		if !state.Available {
			pendingPause = state.paused
			return api.Fail(409, *state.Message)
		}
		item, err := firstRow(s, catchupProgrammesSQL+" AND p.id=?", channel, programme)
		if err != nil {
			return err
		}
		if item == nil {
			return api.Fail(404, catchupUnavailable)
		}
		times, eligible, err := catchupTimes(item, s.Now(), state.WindowHours)
		if err != nil {
			return err
		}
		if !eligible {
			return api.Fail(409, "This programme is not a finished airing within the catch-up window.")
		}
		allowed, err := l.catchupAccess(s, row, item, floor)
		if err != nil {
			return err
		}
		if !allowed {
			return api.Fail(403, catchupLimited)
		}
		attempt.limited = s.Profile.AgeLimit != nil
		address, err = state.template.Expand(catalog.item.URL.String(), times.start, times.end, s.Now(), attempt.limited)
		if err != nil {
			return api.Fail(409, err.Error())
		}
		var ok bool
		address, ok = l.provider.CatchupAddress(address, nil)
		if !ok {
			return api.Fail(409, "This channel’s archive host is not allowed by the IPTV configuration.")
		}
		attempt.evidence, attempt.interval = catchupEvidence(item), times
		attempt.binding, attempt.decision, attempt.source = state.binding, state.decision, state.source
		return nil
	})
	if pendingPause != "" {
		if pauseErr := pauseCatchup(r, channel, pendingPause); pauseErr != nil {
			return nil, liveSource{}, pauseErr
		}
	}
	if err != nil {
		return nil, liveSource{}, err
	}
	key := hashCatchup([]any{attempt.binding, programme, attempt.interval.start, attempt.interval.end, address, attempt.limited, cap})
	return attempt, liveSource{channel: channel, address: address, key: "catchup:" + key,
		group: l.viewers.policy.Group(catalog.item.URL), revision: catalog.live}, nil
}

func (l *liveRoutes) checkCatchup(ctx context.Context, session *liveSession) (api.Profile, error) {
	attempt := session.catchup
	request := session.request
	request.HTTP = (&http.Request{}).WithContext(ctx)
	var profile api.Profile
	var pendingPause string
	err := request.ReadLive(func(s *api.Scope) error {
		profile = s.Profile
		row, floor, err := catchupChannel(s, l.env, attempt.channel)
		if err != nil {
			return err
		}
		state, err := l.evaluateCatchup(s, row, attempt.catalog)
		if err != nil {
			return err
		}
		if !state.Available {
			pendingPause = state.paused
			return api.Fail(409, *state.Message)
		}
		if state.binding != attempt.binding || state.decision != attempt.decision || state.source != attempt.source {
			return api.Fail(409, catchupReasons["stale"])
		}
		if profile.ID != session.profile {
			return api.Fail(409, api.MessageProfileSwitched)
		}
		if profile.AgeLimit != nil && !attempt.limited {
			return api.Fail(403, catchupLimited)
		}
		item, err := firstRow(s, catchupProgrammesSQL+" AND p.id=?", attempt.channel, attempt.programme)
		if err != nil {
			return err
		}
		if item == nil || catchupEvidence(item) != attempt.evidence {
			return api.Fail(409, "This programme’s guide information changed. Open it again from the guide.")
		}
		_, eligible, err := catchupTimes(item, s.Now(), state.WindowHours)
		if err != nil {
			return err
		}
		if !eligible {
			return api.Fail(410, "This programme is no longer within the catch-up window.")
		}
		ok, err := l.catchupAccess(s, row, item, floor)
		if err != nil {
			return err
		}
		if !ok {
			return api.Fail(403, catchupLimited)
		}
		return nil
	})
	if pendingPause != "" {
		if pauseErr := pauseCatchup(&request, attempt.channel, pendingPause); pauseErr != nil {
			return api.Profile{}, liveReadError(pauseErr)
		}
	}
	return profile, liveReadError(err)
}
