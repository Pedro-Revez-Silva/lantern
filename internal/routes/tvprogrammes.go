package routes

import (
	"cmp"
	"encoding/base64"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/media"
	"lantern/internal/nodepath"
)

const (
	tvProgrammePage          = 40
	tvProgrammeHorizon       = 7 * 86400000
	tvProgrammeMaxDuration   = 8 * 3600000
	tvProgrammeNotAvailable  = "This programme is no longer available. Search again for current airings."
	tvProgrammeSearchChanged = "The programme guide or your access changed. Search again for current airings."
)

var (
	tvProgrammeChannelID = regexp.MustCompile(`^tv-[a-f0-9]{24}$`)
	tvProgrammeID        = regexp.MustCompile(`^(tv-[a-f0-9]{24})-[a-f0-9]{32}$`)
	tvProgrammeTime      = regexp.MustCompile(`^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$`)
	tvProgrammeEncoded   = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
	tvProgrammeBinding   = regexp.MustCompile(`^[a-f0-9]{32}$`)
	tvProgrammeControl   = regexp.MustCompile(`[\x00-\x1f\x7f]`)
)

var programmeSearchFamily = rateFamily{Bucket: "programme-search:", Limit: 120, Group: "tv-guide", Members: []familyMember{
	{Node: "http.ts: if (path === 'tv/programmes' || path.startsWith('tv/programmes/')) {", Routes: []string{"* tv/programmes/*"}},
}}

func (g tvGuideRoutes) programmeRoutes(withheld string) []api.Route {
	const path = "tv/programmes/*"
	return []api.Route{
		{Group: "tv-guide", Method: http.MethodOptions, Path: path, Access: api.OpenAccess, Inspect: func(*api.Request) (bool, error) { return true, nil }},
		{
			Group: "tv-guide", Method: "*", Path: path, Withheld: withheld,
			Inspect: g.prepareProgrammeSearch, Handle: tvGuideReply,
		},
	}
}

type tvProgrammeRequest struct {
	query     string
	cursor    *tvProgrammeCursor
	channel   string
	programme string
}

func (g tvGuideRoutes) prepareProgrammeSearch(r *api.Request) (bool, error) {
	if err := programmeSearchFamily.hit(r, r.Device); err != nil {
		return false, err
	}
	if r.HTTP.Method != http.MethodGet {
		return false, api.Fail(404, "Unknown programme search endpoint.")
	}
	input, err := parseTVProgrammeRequest(r)
	if err != nil {
		return false, err
	}
	return g.prepare(r, &input)
}

func validTVProgrammeID(channel, programme string) bool {
	match := tvProgrammeID.FindStringSubmatch(programme)
	return tvProgrammeChannelID.MatchString(channel) && match != nil && match[1] == channel
}

func parseTVProgrammeRequest(r *api.Request) (tvProgrammeRequest, error) {
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	parts := strings.Split(path, "/")
	detail := len(parts) > 2
	if detail && len(parts) != 4 {
		return tvProgrammeRequest{}, api.Fail(404, tvProgrammeNotAvailable)
	}
	params := map[string]string{}
	for _, pair := range r.SearchPairs() {
		key, value := pair[0], pair[1]
		if key != "profile" && (detail || key != "q" && key != "cursor") {
			return tvProgrammeRequest{}, api.Fail(400, "Unknown programme search parameter.")
		}
		if _, seen := params[key]; seen {
			return tvProgrammeRequest{}, api.Fail(400, "Send each programme search parameter once.")
		}
		params[key] = value
	}
	if detail {
		if !validTVProgrammeID(parts[2], parts[3]) {
			return tvProgrammeRequest{}, api.Fail(404, tvProgrammeNotAvailable)
		}
		return tvProgrammeRequest{channel: parts[2], programme: parts[3]}, nil
	}
	query := jsstring.Trim(params["q"])
	length := jsstring.CodePoints(query)
	if length < 2 || length > 100 || tvProgrammeControl.MatchString(query) {
		return tvProgrammeRequest{}, api.Fail(400, "Enter 2 to 100 characters of a programme title.")
	}
	input := tvProgrammeRequest{query: query}
	if raw, exists := params["cursor"]; exists {
		cursor, ok := readTVProgrammeCursor(raw)
		if !ok {
			return tvProgrammeRequest{}, api.Fail(400, "This programme results page is invalid. Search again.")
		}
		input.cursor = &cursor
	}
	return input, nil
}

type tvProgrammeKey struct {
	Start   string  `json:"s"`
	Number  float64 `json:"n"`
	Channel string  `json:"c"`
	ID      string  `json:"p"`
}

type tvProgrammeCursor struct {
	Version int `json:"v"`
	tvProgrammeKey
	Until   float64 `json:"u"`
	Binding string  `json:"b"`
}

func readTVProgrammeCursor(raw string) (tvProgrammeCursor, bool) {
	const safe = 9007199254740991
	cursor := tvProgrammeCursor{Version: 1}
	if len(raw) > 1024 || !tvProgrammeEncoded.MatchString(raw) {
		return cursor, false
	}
	if len(raw)%4 == 1 {
		raw = raw[:len(raw)-1]
	}
	data, err := base64.RawURLEncoding.DecodeString(raw)
	if err != nil {
		return cursor, false
	}
	decoded, err := jsjson.Parse(jsstring.Decode(data))
	object, ok := decoded.(*jsjson.Object)
	if err != nil || !ok || object.Len() != 7 {
		return cursor, false
	}
	version, _ := object.Get("v")
	start, _ := object.Get("s")
	num, _ := object.Get("n")
	channel, _ := object.Get("c")
	id, _ := object.Get("p")
	until, _ := object.Get("u")
	binding, _ := object.Get("b")
	var startOK, numOK, channelOK, idOK, untilOK, bindingOK bool
	cursor.Start, startOK = start.(string)
	cursor.Number, numOK = num.(float64)
	cursor.Channel, channelOK = channel.(string)
	cursor.ID, idOK = id.(string)
	cursor.Until, untilOK = until.(float64)
	cursor.Binding, bindingOK = binding.(string)
	return cursor, version == float64(1) &&
		startOK && tvProgrammeTime.MatchString(cursor.Start) &&
		numOK && math.Abs(cursor.Number) <= safe && cursor.Number == math.Trunc(cursor.Number) &&
		channelOK && idOK && validTVProgrammeID(cursor.Channel, cursor.ID) &&
		untilOK && math.Abs(cursor.Until) <= safe && cursor.Until == math.Trunc(cursor.Until) &&
		bindingOK && tvProgrammeBinding.MatchString(cursor.Binding)
}

func compareTVProgramme(a, b tvProgrammeKey) int {
	if c := cmp.Compare(a.Start, b.Start); c != 0 {
		return c
	}
	if c := cmp.Compare(a.Number, b.Number); c != 0 {
		return c
	}
	if c := cmp.Compare(a.Channel, b.Channel); c != 0 {
		return c
	}
	return cmp.Compare(a.ID, b.ID)
}

type tvProgrammeChannel struct {
	ID        string  `json:"id"`
	Name      string  `json:"name"`
	Number    float64 `json:"number"`
	Group     string  `json:"group"`
	AgeRating any     `json:"ageRating"`
}

type tvProgrammeChannelFacts struct {
	channel       tvProgrammeChannel
	key           string
	configuration string
	guide         tvGuideState
}

func (m tvGuideModel) searchChannel(row media.Row) (*tvProgrammeChannelFacts, error) {
	if row == nil || !row["present"].Truthy() || row["sample"].Truthy() {
		return nil, nil
	}
	id, ok := row["id"].Text()
	if !ok {
		return nil, api.ErrUnproven
	}
	feed := m.Channels[id]
	if feed.Configuration == "" {
		return nil, nil
	}
	age, visible, err := m.visible(row)
	if err != nil || !visible {
		return nil, err
	}
	guide, err := m.queries.tvGuideState(m.scope, row, m.binding(id))
	if err != nil || guide.status != "matched" {
		return nil, err
	}
	name, nameOK := row["name"].Text()
	group, groupOK := row["channel_group"].Text()
	number, numOK := number(row["number"])
	if !nameOK || !groupOK || !numOK || !tvProgrammeChannelID.MatchString(id) {
		return nil, api.ErrUnproven
	}
	return &tvProgrammeChannelFacts{
		channel: tvProgrammeChannel{ID: id, Name: name, Group: group, Number: number, AgeRating: age},
		key:     m.classificationKey(id), configuration: feed.Configuration, guide: guide,
	}, nil
}

type tvProgrammeSearchResult struct {
	Channel   tvProgrammeChannel `json:"channel"`
	Programme tvProgrammeDTO     `json:"programme"`
}

type tvProgrammeSearchPage struct {
	State      string                    `json:"state"`
	Message    any                       `json:"message"`
	Query      string                    `json:"query"`
	ServerTime string                    `json:"serverTime"`
	HorizonEnd string                    `json:"horizonEnd"`
	UpdatedAt  any                       `json:"updatedAt"`
	Warning    *string                   `json:"warning"`
	Results    []tvProgrammeSearchResult `json:"results"`
	NextCursor *string                   `json:"nextCursor"`
}

func (m tvGuideModel) programmeSearch(input tvProgrammeRequest) (any, error) {
	if input.channel != "" {
		return m.programmeReview(input)
	}
	page := tvProgrammeSearchPage{
		State: "ok", Query: input.query, ServerTime: m.nowText, UpdatedAt: m.updatedAt, Warning: m.Warning,
		Results: []tvProgrammeSearchResult{},
	}
	horizon := m.now + tvProgrammeHorizon
	var err error
	page.HorizonEnd, err = jsdate.ISOString(horizon)
	if err != nil {
		return page, err
	}
	switch {
	case !m.Configured:
		page.State, page.Message, page.Warning = "not-configured", "Live TV is not connected. An administrator can configure an IPTV playlist and programme guide.", nil
	case m.ProgrammeSource.Problem:
		page.State, page.Message = "unavailable", "Live TV settings need an administrator before programmes can be searched."
	case !m.ProgrammeSource.Loaded:
		page.State, page.Message = "unavailable", "Live TV could not be refreshed. Try again later."
	}
	if page.State != "ok" {
		return page, nil
	}

	rows, err := scanRows(m.scope, "SELECT * FROM tv_channels WHERE present=1 AND sample=0 ORDER BY number,id")
	if err != nil {
		return page, err
	}
	channels := []*tvProgrammeChannelFacts{}
	for _, row := range rows {
		channel, err := m.searchChannel(row)
		if err != nil {
			return page, err
		}
		if channel != nil {
			channels = append(channels, channel)
		}
	}
	if len(channels) == 0 {
		page.State, page.Message = "no-guide", "No channel available to this profile has a current programme guide."
		return page, nil
	}

	until := horizon
	if input.cursor != nil {
		until = input.cursor.Until
		if until <= m.now || until > horizon {
			return page, api.Fail(409, tvProgrammeSearchChanged)
		}
	}
	needle := tvProgrammeTitleKey(input.query)
	binding, err := m.searchBinding(channels, needle, until)
	if err != nil {
		return page, err
	}
	if input.cursor != nil && binding != input.cursor.Binding {
		return page, api.Fail(409, tvProgrammeSearchChanged)
	}
	page.HorizonEnd, err = jsdate.ISOString(until)
	if err != nil {
		return page, err
	}
	matches, err := m.programmeMatches(channels, needle, input.cursor, page.HorizonEnd, until)
	if err != nil {
		return page, err
	}
	for _, match := range matches[:min(len(matches), tvProgrammePage)] {
		row, err := m.fullProgramme(match.key.ID, match.key.Channel)
		if err != nil {
			return page, err
		}
		programme, err := m.storedProgramme(row, match.channel.AgeRating)
		if err != nil {
			return page, err
		}
		if !programme.Restricted {
			page.Results = append(page.Results, tvProgrammeSearchResult{Channel: match.channel, Programme: programme})
		}
	}
	if len(matches) > tvProgrammePage {
		last := matches[tvProgrammePage-1].key
		raw, err := jsjson.Marshal(tvProgrammeCursor{Version: 1, tvProgrammeKey: last, Until: until, Binding: binding})
		if err != nil {
			return page, err
		}
		cursor := base64.RawURLEncoding.EncodeToString(raw)
		page.NextCursor = &cursor
	}
	return page, nil
}

func tvProgrammeTitleKey(text string) string {
	return jsunicode.ToLower(jsunicode.NFC(text))
}

func (m tvGuideModel) searchBinding(channels []*tvProgrammeChannelFacts, needle string, until float64) (string, error) {
	facts := make([]any, 0, len(channels))
	for _, c := range channels {
		facts = append(facts, []any{c.channel.ID, c.channel.Number, c.channel.Name, c.channel.AgeRating, c.key, c.guide.id, c.configuration})
	}
	ruleRows, err := scanRows(m.scope, "SELECT system,value,age FROM tv_rating_rules WHERE source_key=? ORDER BY system,value", m.queries.guideKey)
	if err != nil {
		return "", err
	}
	rules := make([]any, 0, len(ruleRows))
	for _, row := range ruleRows {
		rules = append(rules, []any{row["system"].JS(), row["value"].JS(), row["age"].JS()})
	}
	profile := m.scope.Profile
	revision, err := jsjson.Marshal([]any{
		"programme-search-v1", profile.ID, profile.AccountID, profile.AgeLimit, m.queries.guideKey,
		m.queries.playlistKey, m.updatedAt, facts, rules,
	})
	if err != nil {
		return "", err
	}
	sealed, err := jsjson.Marshal([]any{digestText(string(revision))[:32], needle, until})
	if err != nil {
		return "", err
	}
	return digestText(string(sealed))[:32], nil
}

type tvProgrammeMatch struct {
	key     tvProgrammeKey
	channel tvProgrammeChannel
}

func (m tvGuideModel) programmeMatches(channels []*tvProgrammeChannelFacts, needle string, cursor *tvProgrammeCursor, end string, until float64) ([]tvProgrammeMatch, error) {
	index := make(map[string]tvProgrammeChannel, len(channels))
	channelIDs := make([]string, 0, len(channels))
	for _, c := range channels {
		index[c.channel.ID] = c.channel
		channelIDs = append(channelIDs, c.channel.ID)
	}
	ids, err := jsjson.Marshal(channelIDs)
	if err != nil {
		return nil, err
	}
	rows, err := scanRows(m.scope, `SELECT p.id,p.channel_id,p.title,p.starts_at,p.ends_at,r.ratings FROM tv_programmes p
		LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id
		WHERE p.channel_id IN (SELECT value FROM json_each(?)) AND p.starts_at>? AND p.starts_at<=? AND p.ends_at IS NOT NULL`, string(ids), m.nowText, end)
	if err != nil {
		return nil, err
	}
	type ratingKey struct{ channel, ratings string }
	hidden := map[ratingKey]bool{}
	var matches []tvProgrammeMatch
	for _, row := range rows {
		channel := index[api.JSString(row["channel_id"].JS())]
		if m.scope.Profile.AgeLimit != nil {
			label := "[]"
			if raw := row["ratings"]; !raw.IsNull() {
				var ok bool
				label, ok = raw.Text()
				if !ok {
					return nil, api.ErrUnproven
				}
			}
			key := ratingKey{channel.ID, label}
			restricted, found := hidden[key]
			if !found {
				ratings, err := tvProgrammeRatings(row)
				if err != nil {
					return nil, err
				}
				age, err := m.queries.tvProgrammeAge(m.scope, channel.AgeRating, ratings)
				if err != nil {
					return nil, err
				}
				restricted = m.restricted(age)
				hidden[key] = restricted
			}
			if restricted {
				continue
			}
		}
		title, ok := row["title"].Text()
		if !ok {
			return nil, api.ErrUnproven
		}
		if !strings.Contains(tvProgrammeTitleKey(title), needle) {
			continue
		}
		inScope, err := programmeInScope(row, m.now, until)
		if err != nil {
			return nil, err
		}
		if !inScope {
			continue
		}
		id, idOK := row["id"].Text()
		start, startOK := row["starts_at"].Text()
		if !idOK || !startOK || !validTVProgrammeID(channel.ID, id) || !tvProgrammeTime.MatchString(start) {
			return nil, api.ErrUnproven
		}
		key := tvProgrammeKey{Start: start, Number: channel.Number, Channel: channel.ID, ID: id}
		if cursor == nil || compareTVProgramme(key, cursor.tvProgrammeKey) > 0 {
			matches = append(matches, tvProgrammeMatch{key: key, channel: channel})
		}
	}
	slices.SortFunc(matches, func(a, b tvProgrammeMatch) int { return compareTVProgramme(a.key, b.key) })
	return matches, nil
}

func programmeInScope(row media.Row, now, until float64) (bool, error) {
	if !row["ends_at"].Truthy() {
		return false, nil
	}
	start, startOK := row["starts_at"].Text()
	end, endOK := row["ends_at"].Text()
	if !startOK || !endOK || !jsdate.Known(start) || !jsdate.Known(end) {
		return false, api.ErrUnproven
	}
	s, sOK := jsdate.Parse(start)
	e, eOK := jsdate.Parse(end)
	return sOK && eOK && s > now && s <= until && e > s && e-s <= tvProgrammeMaxDuration, nil
}

func (m tvGuideModel) fullProgramme(id, channel string) (media.Row, error) {
	return firstRow(m.scope, `SELECT p.*,r.ratings,e.evidence episode_evidence FROM tv_programmes p
		LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id
		LEFT JOIN tv_programme_episode_evidence e ON e.programme_id=p.id
		WHERE p.id=? AND p.channel_id=?`, id, channel)
}

type tvProgrammeReview struct {
	Channel    tvProgrammeChannel `json:"channel"`
	Programme  tvProgrammeDTO     `json:"programme"`
	ServerTime string             `json:"serverTime"`
	UpdatedAt  any                `json:"updatedAt"`
	Warning    *string            `json:"warning"`
	Review     string             `json:"review"`
	Recording  tvProgrammeRecord  `json:"recording"`
}

type tvProgrammeRecord struct {
	Allowed bool `json:"allowed"`
	Reason  any  `json:"reason"`
}

func (m tvGuideModel) programmeReview(input tvProgrammeRequest) (tvProgrammeReview, error) {
	reply, facts, err := m.programmeReviewFacts(input)
	if err != nil {
		return reply, err
	}
	nonce := newID()
	reply.Review = nonce + "." + digestText(nonce+":"+facts)
	return reply, nil
}

func (m tvGuideModel) programmeReviewFacts(input tvProgrammeRequest) (tvProgrammeReview, string, error) {
	reply := tvProgrammeReview{}
	row, err := firstRow(m.scope, "SELECT * FROM tv_channels WHERE id=?", input.channel)
	if err != nil {
		return reply, "", err
	}
	channel, err := m.searchChannel(row)
	if err != nil {
		return reply, "", err
	}
	if channel == nil {
		return reply, "", api.Fail(404, tvProgrammeNotAvailable)
	}
	row, err = m.fullProgramme(input.programme, input.channel)
	if err != nil {
		return reply, "", err
	}
	if row == nil {
		return reply, "", api.Fail(404, tvProgrammeNotAvailable)
	}
	programme, err := m.storedProgramme(row, channel.channel.AgeRating)
	if err != nil {
		return reply, "", err
	}
	inScope, err := programmeInScope(row, m.now, m.now+tvProgrammeHorizon)
	if err != nil {
		return reply, "", err
	}
	if programme.Restricted || !inScope {
		return reply, "", api.Fail(404, tvProgrammeNotAvailable)
	}
	ratings := row["ratings"].JS()
	if ratings == nil {
		ratings = "[]"
	}
	profile := m.scope.Profile
	c := channel.channel
	facts, err := jsjson.Marshal([]any{
		"reviewed-airing-v1", profile.ID, profile.AccountID, profile.AgeLimit,
		c.ID, c.Name, c.Number, c.Group, c.AgeRating, channel.key, m.queries.guideKey, channel.guide.mode, channel.guide.id, channel.configuration,
		programme.ID, row["title"].JS(), row["description"].JS(), row["category"].JS(), programme.Start, row["ends_at"].JS(),
		ratings, row["episode_evidence"].JS(), programme.AgeRating,
	})
	if err != nil {
		return reply, "", err
	}
	reply = tvProgrammeReview{
		Channel: c, Programme: programme, ServerTime: m.nowText, UpdatedAt: m.updatedAt, Warning: m.Warning,
	}
	switch {
	case !m.queries.recordsConfig:
		reply.Recording.Reason = "An administrator must configure recording storage first."
	case !profile.CanRecord:
		reply.Recording.Reason = "Recording is disabled for this profile or household."
	default:
		reply.Recording.Allowed = true
	}
	return reply, string(facts), nil
}
