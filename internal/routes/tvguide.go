package routes

import (
	"context"
	"errors"
	"math"
	"net/http"
	"path/filepath"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
)

var tvGuideTables = []store.Table{
	{Name: "files", Columns: []string{"id", "present"}},
	{Name: "settings", Columns: []string{"key", "value"}},
	{Name: "tv_channels", Columns: []string{"id", "guide_id", "name", "number", "channel_group", "age_rating", "sample", "present", "source_key"}},
	{Name: "tv_channel_mapping", Columns: []string{"channel_id", "source_key", "mode", "guide_id"}},
	{Name: "tv_favorites", Columns: []string{"profile_id", "channel_id"}},
	{Name: "tv_guide_channels", Columns: []string{"id"}},
	{Name: "tv_programmes", Columns: []string{"id", "channel_id", "title", "description", "starts_at", "ends_at", "category"}},
	{Name: "tv_programme_ratings", Columns: []string{"programme_id", "ratings"}},
	{Name: "tv_programme_episode_evidence", Columns: []string{"programme_id", "evidence"}},
	{Name: "tv_rating_rules", Columns: []string{"source_key", "system", "value", "age"}},
}

type tvGuideRoutes struct {
	queries recordingEnv
	client  *http.Client
}

func newTVGuideRoutes(env nodeenv.Options) []api.Route {
	path := env.TV.GuideSocket
	withheld := ""
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || len(path) > 107 {
		withheld = "LANTERN_TV_GUIDE_SOCKET must name the Node guide socket in a private directory"
	}
	g := tvGuideRoutes{queries: newRecordingEnv(env), client: tvGuideClient(path)}
	var routes []api.Route
	for _, path := range []string{"tv", "tv/channel/:channel/*"} {
		routes = append(routes, api.Route{
			Group: "tv-guide", Method: http.MethodGet, Path: path, Tables: tvGuideTables,
			NotReady: "native guide review pending", Withheld: withheld, Inspect: g.prepareGuide, Handle: tvGuideReply,
		})
	}
	return append(routes, g.programmeRoutes(withheld)...)
}

type tvGuideReplyKey struct{}

func tvGuideReply(r *api.Request) (api.Response, error) {
	return r.Context().Value(tvGuideReplyKey{}).(api.Response), nil
}

func (g tvGuideRoutes) prepareGuide(r *api.Request) (bool, error) {
	return g.prepare(r, nil)
}

func (g tvGuideRoutes) prepare(r *api.Request, search *tvProgrammeRequest) (bool, error) {
	snapshot, err := g.snapshot(r, search)
	if errors.Is(err, api.ErrUnproven) {
		return r.HandBack(true, api.Fail(409, "This standalone Lantern server cannot read the stored TV guide data."))
	}
	if err != nil {
		return false, err
	}
	var response any
	err = r.Read(func(s *api.Scope) error {
		var e error
		model, e := g.readModel(s, snapshot)
		if e != nil {
			return e
		}
		if search != nil {
			response, e = model.programmeSearch(*search)
		} else if id := r.Param("channel"); id != "" {
			response, e = model.detail(id)
		} else {
			response, e = model.list(r.SearchEntries())
		}
		return e
	})
	if errors.Is(err, api.ErrUnproven) {
		return r.HandBack(true, api.Fail(409, "This standalone Lantern server cannot read the stored TV guide data."))
	}
	var refusal *api.Error
	if search == nil && errors.As(err, &refusal) && refusal.Status == http.StatusConflict && refusal.Message == api.MessageProfileSwitched {
		return false, api.Fail(http.StatusConflict, "The active profile changed. Reload the channel.")
	}
	if err != nil {
		return false, err
	}
	r.HTTP = r.HTTP.WithContext(context.WithValue(r.Context(), tvGuideReplyKey{}, api.JSON(response)))
	return false, nil
}

type tvGuideModel struct {
	tvGuideSnapshot
	queries   recordingEnv
	scope     *api.Scope
	now       float64
	nowText   string
	updatedAt any
}

func (g tvGuideRoutes) readModel(s *api.Scope, snapshot tvGuideSnapshot) (tvGuideModel, error) {
	model := tvGuideModel{tvGuideSnapshot: snapshot, queries: g.queries, scope: s, now: float64(s.Now())}
	if snapshot.Demo != (s.DemoFlag() != 0) {
		return model, api.ErrUnproven
	}
	if limit := s.Profile.AgeLimit; limit != nil && math.IsNaN(api.Number(limit)) {
		return model, api.ErrUnproven
	}
	if snapshot.Configured {
		generation, err := firstRow(s, "SELECT value FROM settings WHERE key='tv_native_refresh_generation'")
		if err != nil {
			return model, err
		}
		if (generation == nil) != (snapshot.Generation == nil) ||
			generation != nil && !jsEqual(generation["value"], *snapshot.Generation) {
			return model, api.ErrUnproven
		}
	}
	update, err := firstRow(s, "SELECT value FROM settings WHERE key='tv_updated_at'")
	if err != nil {
		return model, err
	}
	model.updatedAt = update["value"].JS()
	model.nowText, err = jsdate.ISOString(model.now)
	if err != nil || snapshot.ProgrammeSource != nil {
		return model, err
	}
	admin, err := firstRow(s, `SELECT 1 FROM accounts a JOIN profiles p ON p.account_id=a.id
		WHERE p.id=? AND a.disabled=0 AND p.disabled=0 AND p.is_manager=1 AND a.is_admin=1`, s.Profile.ID)
	if err != nil {
		return model, err
	}
	if (s.Profile.AccountID != api.DemoHousehold && admin != nil) != snapshot.Administrator {
		return model, api.ErrUnproven
	}
	return model, nil
}

type tvGuideList struct {
	Channels  []tvChannelDTO `json:"channels"`
	Groups    []string       `json:"groups"`
	Total     int            `json:"total"`
	More      bool           `json:"more"`
	Source    string         `json:"source"`
	UpdatedAt any            `json:"updatedAt"`
	Warning   *string        `json:"warning"`
}

func (m tvGuideModel) visible(row media.Row) (any, bool, error) {
	if row == nil || row["sample"].Truthy() && (!m.Demo || m.Configured) ||
		!row["sample"].Truthy() && !m.Configured {
		return nil, false, nil
	}
	key := m.classificationKey(api.JSString(row["id"].JS()))
	age, err := tvClassificationAge(row, key)
	visible := m.scope.Profile.AgeLimit == nil || age != nil && !(api.Number(age) > api.Number(m.scope.Profile.AgeLimit))
	return age, visible, err
}

func (m tvGuideModel) classificationKey(id string) string {
	key := m.queries.playlistKey
	if binding := m.binding(id); binding != "" {
		key = digestText(key + binding)
	}
	return key
}

func (s tvGuideSnapshot) binding(id string) string {
	if s.InvalidSelection {
		return ":programme-selection=invalid"
	}
	return s.Bindings[id]
}

func (m tvGuideModel) detail(id string) (tvChannelDTO, error) {
	row, err := firstRow(m.scope, "SELECT * FROM tv_channels WHERE id=? AND present=1", id)
	if err != nil {
		return tvChannelDTO{}, err
	}
	age, visible, err := m.visible(row)
	if err != nil {
		return tvChannelDTO{}, err
	}
	if !visible {
		return tvChannelDTO{}, api.Fail(http.StatusNotFound, "This channel is unavailable for this profile.")
	}
	return m.channel(row, age, m.now, false)
}

func (m tvGuideModel) list(filters map[string]string) (tvGuideList, error) {
	at := m.now
	if text := filters["at"]; text != "" {
		if !jsdate.Known(text) {
			return tvGuideList{}, api.ErrUnproven
		}
		value, ok := jsdate.Parse(text)
		if !ok || math.Abs(value-m.now) > 7*86400000 {
			return tvGuideList{}, api.Fail(http.StatusBadRequest, "Choose a guide time within seven days.")
		}
		at = value
	}
	limit := api.Number(filters["limit"])
	if limit == 0 || math.IsNaN(limit) {
		limit = 60
	}
	limit = min(500, max(1, limit))
	list := tvGuideList{Channels: []tvChannelDTO{}, Groups: []string{}, Source: "not-configured", UpdatedAt: m.updatedAt, Warning: m.Warning}
	switch {
	case m.Configured:
		list.Source = "configured"
	case m.Demo:
		list.Source = "demo"
	}
	rows, err := scanRows(m.scope, "SELECT * FROM tv_channels WHERE present=1 ORDER BY number,name,rowid")
	if err != nil {
		return list, err
	}
	groups := make(map[string]bool)
	query := jsunicode.ToLower(filters["q"])
	for _, row := range rows {
		age, visible, err := m.visible(row)
		if err != nil {
			return list, err
		}
		if !visible {
			continue
		}
		group, groupOK := row["channel_group"].Text()
		name, nameOK := row["name"].Text()
		if !groupOK || !nameOK {
			return list, api.ErrUnproven
		}
		if !groups[group] {
			groups[group] = true
			list.Groups = append(list.Groups, group)
		}
		if !strings.Contains(jsunicode.ToLower(name), query) || filters["group"] != "" && group != filters["group"] {
			continue
		}
		if filters["favorite"] == "true" {
			favorite, err := m.favorite(row["id"].JS())
			if err != nil {
				return list, err
			}
			if !favorite {
				continue
			}
		}
		list.Total++
		if len(list.Channels) >= int(limit) {
			continue
		}
		channel, err := m.channel(row, age, at, true)
		if err != nil {
			return list, err
		}
		list.Channels = append(list.Channels, channel)
	}
	slices.SortFunc(list.Groups, func(a, b string) int {
		return slices.Compare(jsstring.Units(a), jsstring.Units(b))
	})
	list.More = float64(list.Total) > limit
	return list, nil
}

type tvChannelDTO struct {
	ID                     string                  `json:"id"`
	Name                   string                  `json:"name"`
	Number                 any                     `json:"number"`
	Group                  string                  `json:"group"`
	AgeRating              any                     `json:"ageRating"`
	ClassificationRevision jsjson.Optional[string] `json:"classificationRevision"`
	Sample                 bool                    `json:"sample"`
	Favorite               bool                    `json:"favorite"`
	Available              bool                    `json:"available"`
	PlaybackAllowed        bool                    `json:"playbackAllowed"`
	AccessChangeAt         any                     `json:"accessChangeAt"`
	ServerTime             string                  `json:"serverTime"`
	GuideStatus            string                  `json:"guideStatus"`
	Format                 string                  `json:"format"`
	Programmes             []tvProgrammeDTO        `json:"programmes"`
	Now                    *tvProgrammeDTO         `json:"now"`
	Next                   *tvProgrammeDTO         `json:"next"`
}

func (m tvGuideModel) favorite(id any) (bool, error) {
	row, err := firstRow(m.scope, "SELECT channel_id FROM tv_favorites WHERE profile_id=? AND channel_id=?", m.scope.Profile.ID, id)
	return row != nil, err
}

func (m tvGuideModel) channel(row media.Row, age any, at float64, listing bool) (tvChannelDTO, error) {
	id, idOK := row["id"].Text()
	name, nameOK := row["name"].Text()
	group, groupOK := row["channel_group"].Text()
	if !idOK || !nameOK || !groupOK {
		return tvChannelDTO{}, api.ErrUnproven
	}
	if _, ok := number(row["number"]); !ok {
		return tvChannelDTO{}, api.ErrUnproven
	}
	dto := tvChannelDTO{
		ID: id, Name: name, Number: row["number"].JS(), Group: group, AgeRating: age,
		Sample: row["sample"].Truthy(), ServerTime: m.nowText, Format: "hls",
	}
	feed, hasStream := m.Channels[id]
	if m.Administrator {
		revision := m.WithoutStream[id]
		if hasStream {
			revision = feed.Revision
		}
		if revision == "" {
			return dto, api.ErrUnproven
		}
		dto.ClassificationRevision = jsjson.Some(revision)
	}
	var err error
	guide, err := m.queries.tvGuideState(m.scope, row, m.binding(id))
	if err != nil {
		return dto, err
	}
	dto.GuideStatus = guide.status
	dto.Favorite, err = m.favorite(id)
	if err != nil {
		return dto, err
	}
	switch {
	case dto.Sample:
		file := "demo-sintel"
		if id == "demo-family" {
			file = "demo-big-buck-bunny"
		}
		present, err := firstRow(m.scope, "SELECT id FROM files WHERE id=? AND present=1", file)
		if err != nil {
			return dto, err
		}
		dto.Available, dto.Format = present != nil, "file"
	case hasStream:
		dto.Available, dto.Format = feed.Available, feed.Format
	}
	dto.PlaybackAllowed, dto.AccessChangeAt, err = m.playback(id, dto.GuideStatus, age)
	if err != nil {
		return dto, err
	}
	dto.Programmes, dto.Now, dto.Next, err = m.programmes(dto, at)
	if listing {
		dto.Programmes = []tvProgrammeDTO{}
	}
	return dto, err
}
