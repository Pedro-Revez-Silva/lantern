package routes

import (
	"math"
	"net/http"
	"regexp"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/livetv"
	"lantern/internal/media"
	"lantern/internal/store"
)

const catchupAdminRefused = "Catch-up settings require a native server administrator profile without content limits."
const catchupReviewMissing = "This catch-up review no longer exists."

var catchupAdminReview = regexp.MustCompile(`^reviews/([a-f0-9]{32})(?:/(confirm|cancel))?$`)
var catchupAdminDecision = regexp.MustCompile(`^decisions/([a-f0-9]{32})/disable$`)

var catchupManagementTables = append(append([]store.Table{}, tvGuideTables...),
	store.Table{Name: "tv_catchup_reviews"},
	store.Table{Name: "tv_catchup_decisions"},
	store.Table{Name: "tv_catchup_events"},
)

type catchupSettingDTO struct {
	State string  `json:"state"`
	Error *string `json:"error"`
}

func (l *liveRoutes) catchupSetting() catchupSettingDTO {
	switch jsstring.Trim(l.env.tv.Catchup) {
	case "", "off":
		return catchupSettingDTO{State: "off"}
	case "reviewed":
		return catchupSettingDTO{State: "reviewed"}
	default:
		reason := "LANTERN_IPTV_CATCHUP must be off or reviewed."
		return catchupSettingDTO{State: "invalid", Error: &reason}
	}
}

func requireCatchupAdmin(s *api.Scope) error {
	if s.Profile.AgeLimit != nil || s.Profile.AccountID == api.DemoHousehold {
		return api.Fail(403, catchupAdminRefused)
	}
	if _, err := s.RequireAdministrator(); err != nil {
		return api.Fail(403, catchupAdminRefused)
	}
	return nil
}

func (l *liveRoutes) manageCatchup(r *api.Request) (api.Response, error) {
	method := r.HTTP.Method
	if method != http.MethodGet {
		if err := r.RateLimit("tv-catchup:manage:"+r.Device, 30); err != nil {
			return api.Response{}, err
		}
	}
	if err := r.ReadLive(requireCatchupAdmin); err != nil {
		return api.Response{}, err
	}
	if err := l.checkOwner(); err != nil {
		return api.Response{}, err
	}
	p := strings.TrimPrefix(strings.TrimPrefix(r.Param("catchupAdminPath"), "/"), "/")
	if method == http.MethodGet && p == "" {
		return l.listCatchupManagement(r)
	}
	if len(r.HTTP.URL.Query()) != 0 {
		return api.Response{}, api.Fail(400, "Catch-up settings requests take no query parameters.")
	}
	review := catchupAdminReview.FindStringSubmatch(p)
	if method == http.MethodGet && review != nil && review[2] == "" {
		return l.catchupReviewResponse(r, review[1], 200, nil)
	}
	if method == http.MethodPost {
		switch {
		case p == "reviews":
			return l.previewCatchupDecision(r)
		case review != nil && review[2] != "":
			if _, err := shaped(r, true, nil); err != nil {
				return api.Response{}, err
			}
			return l.changeCatchupReview(r, review[1], review[2])
		default:
			if decision := catchupAdminDecision.FindStringSubmatch(p); decision != nil {
				if _, err := shaped(r, true, nil); err != nil {
					return api.Response{}, err
				}
				return l.disableCatchupDecision(r, decision[1])
			}
		}
	}
	return api.Response{}, api.Fail(404, "Unknown catch-up settings endpoint.")
}

func (l *liveRoutes) catchupManagementCatalog(r *api.Request) (tvCatalog, error) {
	if l.catalog.publishesGuide {
		if err := l.catalog.refresh(r.Context(), false, r.Write); err != nil {
			return tvCatalog{}, liveReadError(err)
		}
	}
	var live, catchup string
	err := r.ReadLive(func(s *api.Scope) error {
		if err := requireCatchupAdmin(s); err != nil {
			return err
		}
		var err error
		live, err = liveCatalogRevision(s)
		if err != nil {
			return err
		}
		catchup, err = liveSetting(s, tvCatchupRevisionKey)
		return err
	})
	if err != nil || live == "" || catchup == "" {
		return tvCatalog{}, err
	}
	return l.catalog.recoverCatalog(r.Context(), live, catchup), nil
}

func (l *liveRoutes) cachedCatchupManagementCatalog(q recordingQueries) (tvCatalog, error) {
	l.catalog.mu.Lock()
	catalog := l.catalog.catalog
	l.catalog.mu.Unlock()
	return currentCatchupManagementCatalog(q, catalog)
}

func currentCatchupManagementCatalog(q recordingQueries, catalog tvCatalog) (tvCatalog, error) {
	if catalog.revision == "" || catalog.catchupRevision == "" {
		return tvCatalog{}, nil
	}
	live, err := liveCatalogRevision(q)
	if err != nil {
		return tvCatalog{}, err
	}
	hints, err := liveSetting(q, tvCatchupRevisionKey)
	if err != nil || live != catalog.revision || hints != catalog.catchupRevision {
		return tvCatalog{}, err
	}
	return catalog, nil
}

type catchupCandidate struct {
	template               livetv.CatchupTemplate
	binding, state, reason string
	guide                  tvGuideState
	origin                 bool
}

func (l *liveRoutes) reviewCatchupChannel(q recordingQueries, catalog tvCatalog, row media.Row, id string, now int64) (catchupCandidate, error) {
	hint, ok := catalog.catchups[id]
	if !ok {
		return catchupCandidate{state: "none", reason: "This channel’s playlist declares no catch-up."}, nil
	}
	unsupported := func(reason string) catchupCandidate {
		return catchupCandidate{state: "unsupported", reason: reason}
	}
	if _, selected := l.catalog.selection.entries[id]; selected {
		return unsupported("Catch-up is unavailable for channels with an MPEG-TS programme selection."), nil
	}
	item := catalog.channels[id]
	var address string
	if item.URL != nil {
		address = item.URL.String()
	}
	template, reason := livetv.ReviewCatchupTemplate(hint, address)
	if reason != "" {
		return unsupported(reason), nil
	}
	if row == nil || row["sample"].Truthy() {
		return unsupported("This channel is unavailable."), nil
	}
	if item.URL == nil || l.viewers.policyErr != nil || l.catalog.selection.problem != "" {
		return unsupported("Live TV settings are invalid."), nil
	}
	guide, err := l.env.tvGuideState(q, row, "")
	if err != nil {
		return catchupCandidate{}, err
	}
	binding := l.catchupChannelBinding(id, item, template, guide)
	hour := now / 3600000 * 3600000
	raw, err := template.Expand(address, hour-3600000, hour, hour, false)
	var origin bool
	if err == nil {
		_, origin = l.provider.CatchupAddress(raw, nil)
	}
	return catchupCandidate{template: template, binding: binding, state: "candidate", guide: guide, origin: origin}, nil
}

func (l *liveRoutes) catchupChannelBinding(id string, item tvLoadedChannel, template livetv.CatchupTemplate, guide tvGuideState) string {
	return hashCatchup([]any{"tv-catchup-v1", id, l.catchupSource(item), template.Binding(), l.env.guideKey, guide.mode, guide.id})
}

type catchupDecisionDTO struct {
	ID          any `json:"id"`
	State       any `json:"state"`
	Reason      any `json:"reason"`
	Window      any `json:"windowHours"`
	ConfirmedAt any `json:"confirmedAt"`
	ConfirmedBy any `json:"confirmedBy"`
}

type catchupChannelDTO struct {
	ID           any                 `json:"channelId"`
	Name         any                 `json:"name"`
	Number       any                 `json:"number"`
	Revision     *string             `json:"revision"`
	Declaration  *jsjson.Object      `json:"declaration"`
	Decision     *catchupDecisionDTO `json:"decision"`
	GuideMatched bool                `json:"guideMatched"`
}

type catchupEventDTO struct {
	ID      any `json:"id"`
	Kind    any `json:"kind"`
	Channel any `json:"channelId"`
	At      any `json:"at"`
	Detail  any `json:"detail"`
}

type catchupManagementDTO struct {
	Protocol int                 `json:"protocol"`
	Setting  catchupSettingDTO   `json:"setting"`
	Loaded   bool                `json:"loaded"`
	Total    int                 `json:"total"`
	Channels []catchupChannelDTO `json:"channels"`
	Active   int                 `json:"activeLeases"`
	Events   []catchupEventDTO   `json:"events"`
}

type catchupPause struct {
	channel, decision string
}

func (l *liveRoutes) listCatchupManagement(r *api.Request) (api.Response, error) {
	catalog, err := l.catchupManagementCatalog(r)
	if err != nil {
		return api.Response{}, err
	}
	text, _ := r.SearchParam("q")
	query := jsstring.Units(jsunicode.ToLower(jsstring.Trim(text)))
	text = jsstring.FromUnits(query[:min(len(query), 100)])
	textLimit, _ := r.SearchParam("limit")
	limit := api.Number(textLimit)
	if limit == 0 || math.IsNaN(limit) {
		limit = 60
	}
	size := int(min(200, max(1, limit)))
	var out catchupManagementDTO
	var paused []catchupPause
	read := func(s *api.Scope) error {
		if err := requireCatchupAdmin(s); err != nil {
			return err
		}
		current, err := currentCatchupManagementCatalog(s, catalog)
		if err != nil {
			return err
		}
		out, paused, err = l.readCatchupManagement(s, current, text, size)
		return err
	}
	if err := r.ReadLive(read); err != nil {
		return api.Response{}, err
	}
	if len(paused) != 0 {
		if err := r.Write(func(w *api.Writing) error {
			if err := requireCatchupAdmin(&w.Scope); err != nil {
				return err
			}
			for _, item := range paused {
				if err := pauseCatchupDecision(w, item.channel, item.decision); err != nil {
					return err
				}
			}
			return nil
		}); err != nil {
			return api.Response{}, err
		}
		if err := r.ReadLive(read); err != nil {
			return api.Response{}, err
		}
	}
	l.viewers.mu.Lock()
	for _, session := range l.viewers.sessions {
		if session.catchup != nil {
			out.Active++
		}
	}
	l.viewers.mu.Unlock()
	return catchupManagementResponse(200, out), nil
}

func (l *liveRoutes) readCatchupManagement(s *api.Scope, catalog tvCatalog, query string, limit int) (catchupManagementDTO, []catchupPause, error) {
	out := catchupManagementDTO{Protocol: 1, Setting: l.catchupSetting(), Loaded: catalog.revision != "",
		Channels: []catchupChannelDTO{}, Events: []catchupEventDTO{}}
	var paused []catchupPause
	rows, err := scanRows(s, `SELECT c.*,EXISTS(SELECT 1 FROM tv_catchup_decisions d WHERE d.channel_id=c.id) has_catchup_decision
		FROM tv_channels c WHERE c.present=1 AND c.sample=0 ORDER BY c.number,c.name`)
	if err != nil {
		return out, nil, err
	}
	for _, channel := range rows {
		id := tunerRowText(channel, "id")
		_, hint := catalog.catchups[id]
		if (!hint && !channel["has_catchup_decision"].Truthy()) || !strings.Contains(jsunicode.ToLower(tunerRowText(channel, "name")), query) {
			continue
		}
		out.Total++
		if len(out.Channels) == limit {
			continue
		}
		state, pause, err := l.catchupChannelView(s, catalog, channel)
		if err != nil {
			return out, nil, err
		}
		out.Channels = append(out.Channels, state)
		if pause != "" {
			paused = append(paused, catchupPause{id, pause})
		}
	}
	events, err := scanRows(s, "SELECT * FROM tv_catchup_events ORDER BY at DESC,rowid DESC LIMIT 30")
	if err != nil {
		return out, nil, err
	}
	for _, evt := range events {
		detail, err := jsjson.Parse(tunerRowText(evt, "detail"))
		if err != nil {
			return out, nil, api.ErrUnproven
		}
		out.Events = append(out.Events, catchupEventDTO{evt["id"].JS(), evt["kind"].JS(), evt["channel_id"].JS(), evt["at"].JS(), detail})
	}
	return out, paused, nil
}

func (l *liveRoutes) catchupChannelView(s *api.Scope, catalog tvCatalog, row media.Row) (catchupChannelDTO, string, error) {
	id := tunerRowText(row, "id")
	out := catchupChannelDTO{ID: id, Name: row["name"].JS(), Number: row["number"].JS()}
	candidate, err := l.reviewCatchupChannel(s, catalog, row, id, s.Now())
	if err != nil {
		return out, "", err
	}
	out.Declaration = jsjson.NewObject()
	out.Declaration.Set("state", candidate.state)
	guide := candidate.guide
	switch candidate.state {
	case "candidate":
		revision := candidate.binding[:32]
		out.Revision = &revision
		out.Declaration.Set("mode", candidate.template.Mode())
		out.Declaration.Set("declaredDays", candidate.template.Days())
		out.Declaration.Set("substitutions", candidate.template.Substitutions())
		out.Declaration.Set("originAllowed", candidate.origin)
	default:
		guide, err = l.env.tvGuideState(s, row, "")
		if err != nil {
			return out, "", err
		}
		if candidate.state == "unsupported" {
			out.Declaration.Set("reason", candidate.reason)
		}
	}
	out.GuideMatched = guide.status == "matched"
	decision, err := catchupDecision(s, id)
	if err != nil {
		return out, "", err
	}
	if decision == nil {
		decision, err = firstRow(s, "SELECT * FROM tv_catchup_decisions WHERE channel_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1", id)
		if err != nil || decision == nil {
			return out, "", err
		}
	}
	holder, err := firstRow(s, "SELECT name FROM profiles WHERE id=?", decision["actor_id"].JS())
	if err != nil {
		return out, "", err
	}
	name := holder["name"].JS()
	if name == nil {
		name = "Unavailable profile"
	}
	state, pause := tunerRowText(decision, "state"), ""
	if state == "active" {
		if candidate.binding != "" && l.catchupSetting().State == "reviewed" && l.viewers.policyErr == nil {
			eligible, err := catchupActor(s, decision)
			if err != nil {
				return out, "", err
			}
			if !eligible {
				pause = tunerRowText(decision, "id")
			}
		}
		if candidate.binding == "" || !jsEqual(decision["binding"], candidate.binding) {
			state = "stale"
		}
	}
	out.Decision = &catchupDecisionDTO{decision["id"].JS(), state, decision["reason"].JS(), decision["window_hours"].JS(), decision["created_at"].JS(), name}
	return out, pause, nil
}
