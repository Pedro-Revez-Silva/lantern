package routes

import (
	"context"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
)

const (
	migrationItemPageSize      = 50
	migrationUserStatePageSize = 200
	migrationRuntimeLimit      = 10 * 86400 * 10_000_000
	migrationSubtitleBytes     = 2 * 1048576
	migrationItemFields        = "Path,ProviderIds,Overview,Genres,People,Studios,Taglines,OfficialRating,CommunityRating,CriticRating,OriginalTitle,PremiereDate,EndDate,ProductionLocations,MediaSources,MediaStreams,Status,DisplayOrder"
)

var (
	migrationIMDB        = regexp.MustCompile(`^tt[0-9]{5,10}$`)
	migrationLanguage    = regexp.MustCompile(`^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$`)
	migrationPeopleTypes = []string{"Actor", "Director", "Writer", "Producer", "GuestStar", "Composer"}
)

type migrationSourcePerson struct {
	Name  string  `json:"name"`
	Role  string  `json:"role"`
	Type  string  `json:"type"`
	ID    *string `json:"id"`
	Image *string `json:"image"`
}

type migrationProviderIDs struct {
	TMDB jsjson.Optional[string] `json:"tmdb"`
	IMDB jsjson.Optional[string] `json:"imdb"`
	TVDB jsjson.Optional[string] `json:"tvdb"`
}

type migrationSourceSubtitle struct {
	Index    int64   `json:"index"`
	Codec    string  `json:"codec"`
	Language string  `json:"language"`
	Title    string  `json:"title"`
	External bool    `json:"external"`
	Path     *string `json:"path"`
	Forced   bool    `json:"forced"`
}

type migrationSourceItem struct {
	ID              string                    `json:"id"`
	Type            string                    `json:"type"`
	Name            string                    `json:"name"`
	OriginalTitle   string                    `json:"originalTitle"`
	Year            *int64                    `json:"year"`
	Premiere        *string                   `json:"premiere"`
	EndDate         *string                   `json:"endDate"`
	Overview        string                    `json:"overview"`
	Tagline         string                    `json:"tagline"`
	Genres          []string                  `json:"genres"`
	Studios         []string                  `json:"studios"`
	Countries       []string                  `json:"countries"`
	OfficialRating  string                    `json:"officialRating"`
	CommunityRating *float64                  `json:"communityRating"`
	CriticRating    *float64                  `json:"criticRating"`
	Status          string                    `json:"status"`
	People          []migrationSourcePerson   `json:"people"`
	ProviderIDs     migrationProviderIDs      `json:"providerIds"`
	Path            *string                   `json:"path"`
	SeriesID        *string                   `json:"seriesId"`
	SeasonID        *string                   `json:"seasonId"`
	SeriesName      string                    `json:"seriesName"`
	Season          *int64                    `json:"season"`
	Episode         *int64                    `json:"episode"`
	EpisodeEnd      *int64                    `json:"episodeEnd"`
	DisplayOrder    string                    `json:"displayOrder"`
	RuntimeTicks    *int64                    `json:"runtimeTicks"`
	Poster          *string                   `json:"poster"`
	Backdrop        *string                   `json:"backdrop"`
	MediaSourceID   *string                   `json:"mediaSourceId"`
	MediaSources    int                       `json:"mediaSources"`
	Subtitles       []migrationSourceSubtitle `json:"subtitles"`
	Valid           bool                      `json:"valid"`
}

func migrationKind(sourceType string) string {
	switch sourceType {
	case "Movie":
		return "movie"
	case "Series":
		return "series"
	case "Episode":
		return "episode"
	default:
		return ""
	}
}

func migrationPtr(text string) *string {
	if text == "" {
		return nil
	}
	return &text
}

func migrationInt(value any, low, high int64) *int64 {
	n, ok := metadataInt(value, low, high)
	if !ok {
		return nil
	}
	return &n
}

func migrationIntOrZero(value any, high int64) int64 {
	number, _ := metadataInt(value, 0, high)
	return number
}

func migrationArrayFirst(value any) any {
	if values, _ := value.([]any); len(values) != 0 {
		return values[0]
	}
	return nil
}

func migrationRounded(value any, high float64) *float64 {
	number, ok := value.(float64)
	if !ok || math.IsNaN(number) || number < 0 || number > high {
		return nil
	}
	result := math.Floor(number*10+.5) / 10
	return &result
}

func migrationFlag(value any) bool {
	b, _ := value.(bool)
	return b
}

func migrationTag(value any) *string {
	tag, _ := value.(string)
	if !jellyfinMetadataTag.MatchString(tag) {
		return nil
	}
	return &tag
}

func migrationSourcePath(value any) string {
	text, _ := value.(string)
	return cleanMetadataPath(text, false)
}

func migrationISOTime(value any) *string {
	text, _ := value.(string)
	if text == "" || strings.HasPrefix(text, "0001-") {
		return nil
	}
	instant, ok := jsdate.ParseSourceTimestamp(text)
	if !ok || math.IsNaN(instant) || instant < float64(time.Date(1870, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()) ||
		instant > float64(time.Date(2100, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()) {
		return nil
	}
	result, err := jsdate.ISOString(instant)
	if err != nil {
		return nil
	}
	return &result
}

func migrationSourceNames(raw any, limit int) []string {
	result := []string{}
	for _, entry := range metadataArray(raw, limit*2) {
		if _, ok := entry.(string); !ok {
			entry = metadataField(entry, "Name")
		}
		if name := jellyfinShortText(entry, 120); name != "" && !slices.Contains(result, name) {
			result = append(result, name)
			if len(result) == limit {
				break
			}
		}
	}
	return result
}

func migrationSourcePeople(values any) []migrationSourcePerson {
	result := []migrationSourcePerson{}
	var considered int
	for _, person := range metadataArray(values, 200) {
		kind := credentialValueString(metadataField(person, "Type"))
		if !slices.Contains(migrationPeopleTypes, kind) {
			continue
		}
		considered++
		name := jellyfinShortText(metadataField(person, "Name"), 120)
		if name != "" {
			result = append(result, migrationSourcePerson{
				Name:  name,
				Role:  jellyfinShortText(metadataField(person, "Role"), 120),
				Type:  kind,
				ID:    migrationPtr(jellyfinMetadataGUID(metadataField(person, "Id"))),
				Image: migrationTag(metadataField(person, "PrimaryImageTag")),
			})
		}
		if considered == 60 {
			break
		}
	}
	return result
}

func migrationSourceSubtitles(source any) []migrationSourceSubtitle {
	result := []migrationSourceSubtitle{}
	var considered int
	for _, raw := range metadataArray(metadataField(source, "MediaStreams"), 200) {
		if metadataField(raw, "Type") != "Subtitle" {
			continue
		}
		considered++
		if index, ok := metadataInt(metadataField(raw, "Index"), 0, 10000); ok {
			title := metadataField(raw, "Title")
			if title == nil {
				title = metadataField(raw, "DisplayTitle")
			}
			sub := migrationSourceSubtitle{
				Index:    index,
				Codec:    jsunicode.ToLower(jellyfinShortText(metadataField(raw, "Codec"), 30)),
				Language: jellyfinShortText(metadataField(raw, "Language"), 35),
				Title:    jellyfinShortText(title, 120),
				External: migrationFlag(metadataField(raw, "IsExternal")),
				Forced:   migrationFlag(metadataField(raw, "IsForced")),
			}
			if sub.External {
				sub.Path = migrationPtr(migrationSourcePath(metadataField(raw, "Path")))
			}
			result = append(result, sub)
		}
		if considered == 60 {
			break
		}
	}
	return result
}

func migrationSourceProviders(value any) migrationProviderIDs {
	out := migrationProviderIDs{}
	ids, ok := value.(*jsjson.Object)
	if !ok {
		return out
	}
	provider := func(key string, pattern *regexp.Regexp) string {
		for _, k := range ids.Keys() {
			if jsunicode.ToLower(k) != key {
				continue
			}
			text, _ := metadataField(ids, k).(string)
			if pattern.MatchString(text) {
				return text
			}
			break
		}
		return ""
	}
	if name := provider("tmdb", jellyfinMetadataTMDB); name != "" {
		if value, _ := strconv.ParseInt(name, 10, 64); value <= 2147483647 {
			out.TMDB = jsjson.Some(name)
		}
	}
	if name := provider("imdb", migrationIMDB); name != "" {
		out.IMDB = jsjson.Some(name)
	}
	if name := provider("tvdb", jellyfinMetadataTMDB); name != "" {
		out.TVDB = jsjson.Some(name)
	}
	return out
}

func normalizeMigrationSourceItem(raw any, serverID string) *migrationSourceItem {
	id := jellyfinMetadataGUID(metadataField(raw, "Id"))
	kind, _ := metadataField(raw, "Type").(string)
	if id == "" || migrationKind(kind) == "" {
		return nil
	}
	name := jellyfinShortText(metadataField(raw, "Name"), 300)
	series := migrationPtr(jellyfinMetadataGUID(metadataField(raw, "SeriesId")))
	sources := metadataArray(metadataField(raw, "MediaSources"), 20)
	var primarySource any
	if len(sources) > 0 {
		primarySource = sources[0]
	}
	server := jellyfinMetadataGUID(metadataField(raw, "ServerId"))
	return &migrationSourceItem{
		ID:              id,
		Type:            kind,
		Name:            name,
		OriginalTitle:   jellyfinShortText(metadataField(raw, "OriginalTitle"), 300),
		Year:            migrationInt(metadataField(raw, "ProductionYear"), 1870, 2100),
		Premiere:        migrationISOTime(metadataField(raw, "PremiereDate")),
		EndDate:         migrationISOTime(metadataField(raw, "EndDate")),
		Overview:        metadataText(metadataField(raw, "Overview"), 4000),
		Tagline:         jellyfinShortText(migrationArrayFirst(metadataField(raw, "Taglines")), 500),
		Genres:          migrationSourceNames(metadataField(raw, "Genres"), 20),
		Studios:         migrationSourceNames(metadataField(raw, "Studios"), 20),
		Countries:       migrationSourceNames(metadataField(raw, "ProductionLocations"), 10),
		OfficialRating:  jellyfinShortText(metadataField(raw, "OfficialRating"), 20),
		CommunityRating: migrationRounded(metadataField(raw, "CommunityRating"), 10),
		CriticRating:    migrationRounded(metadataField(raw, "CriticRating"), 100),
		Status:          jellyfinShortText(metadataField(raw, "Status"), 40),
		People:          migrationSourcePeople(metadataField(raw, "People")),
		ProviderIDs:     migrationSourceProviders(metadataField(raw, "ProviderIds")),
		Path:            migrationPtr(migrationSourcePath(metadataField(raw, "Path"))),
		SeriesID:        series,
		SeasonID:        migrationPtr(jellyfinMetadataGUID(metadataField(raw, "SeasonId"))),
		SeriesName:      jellyfinShortText(metadataField(raw, "SeriesName"), 300),
		Season:          migrationInt(metadataField(raw, "ParentIndexNumber"), 0, 10000),
		Episode:         migrationInt(metadataField(raw, "IndexNumber"), 0, 10000),
		EpisodeEnd:      migrationInt(metadataField(raw, "IndexNumberEnd"), 0, 10000),
		DisplayOrder:    jsunicode.ToLower(jellyfinShortText(metadataField(raw, "DisplayOrder"), 40)),
		RuntimeTicks:    migrationInt(metadataField(raw, "RunTimeTicks"), 0, migrationRuntimeLimit),
		Poster:          migrationTag(metadataField(metadataField(raw, "ImageTags"), "Primary")),
		Backdrop:        migrationTag(migrationArrayFirst(metadataField(raw, "BackdropImageTags"))),
		MediaSourceID:   migrationPtr(jellyfinMetadataGUID(metadataField(primarySource, "Id"))),
		MediaSources:    len(sources),
		Subtitles:       migrationSourceSubtitles(primarySource),
		Valid:           name != "" && (server == "" || server == serverID) && (kind != "Episode" || series != nil),
	}
}

func migrationUnreadable() error { return api.Fail(502, jellyfinMetadataUnreadable) }

func migrationSourcePage(value *jsjson.Object, limit int) (int64, []any, error) {
	total, ok := metadataInt(metadataField(value, "TotalRecordCount"), 0, metadataSafeInt)
	items, isList := metadataField(value, "Items").([]any)
	if !ok || !isList || len(items) > limit {
		return 0, nil, migrationUnreadable()
	}
	return total, items, nil
}

func (c jellyfinMetadataConfig) migrationItems(ctx context.Context, server string, mapping jellyfinMetadataMapping, itemType string, start int64) (int64, []*migrationSourceItem, error) {
	args := []metadataParameter{
		{"Recursive", "true"}, {"IncludeItemTypes", itemType}, {"Fields", migrationItemFields},
		{"SortBy", "SortName,ProductionYear"}, {"SortOrder", "Ascending"},
		{"StartIndex", strconv.FormatInt(start, 10)}, {"Limit", strconv.Itoa(migrationItemPageSize)},
		{"EnableUserData", "false"}, {"EnableImages", "true"}, {"EnableTotalRecordCount", "true"},
	}
	if mapping.parent != nil {
		args = append(args, metadataParameter{"ParentId", *mapping.parent})
	}
	if c.user != nil {
		args = append(args, metadataParameter{"userId", *c.user})
	}
	reply, err := c.getJSON(ctx, "Items", args...)
	if err != nil {
		return 0, nil, err
	}
	total, raw, err := migrationSourcePage(reply, migrationItemPageSize)
	if err != nil {
		return 0, nil, err
	}
	items := make([]*migrationSourceItem, len(raw))
	for i, item := range raw {
		items[i] = normalizeMigrationSourceItem(item, server)
	}
	return total, items, nil
}

func (c jellyfinMetadataConfig) migrationItemsByID(ctx context.Context, server string, ids []string) (map[string]*migrationSourceItem, error) {
	found := make(map[string]*migrationSourceItem)
	if len(ids) == 0 {
		return found, nil
	}
	if len(ids) > 50 || slices.ContainsFunc(ids, func(id string) bool { return !metadataReviewID.MatchString(id) }) {
		return nil, api.Fail(500, jellyfinMetadataUnreadable)
	}
	args := []metadataParameter{
		{"Ids", strings.Join(ids, ",")}, {"Fields", migrationItemFields},
		{"EnableUserData", "false"}, {"EnableImages", "true"}, {"EnableTotalRecordCount", "true"},
	}
	if c.user != nil {
		args = append(args, metadataParameter{"userId", *c.user})
	}
	reply, err := c.getJSON(ctx, "Items", args...)
	if err != nil {
		return nil, err
	}
	_, raw, err := migrationSourcePage(reply, len(ids))
	if err != nil {
		return nil, err
	}
	for _, entry := range raw {
		if item := normalizeMigrationSourceItem(entry, server); item != nil && slices.Contains(ids, item.ID) {
			found[item.ID] = item
		}
	}
	return found, nil
}

func (c jellyfinMetadataConfig) migrationSourceList(ctx context.Context, endpoint string, bytes int64, limit int) ([]any, error) {
	status, _, raw, err := c.get(ctx, endpoint, nil, "application/json", bytes)
	if err != nil {
		return nil, err
	}
	switch status {
	case 401, 403:
		return nil, api.Fail(502, jellyfinMetadataRefused)
	case 200:
	default:
		return nil, api.Fail(502, jellyfinMetadataUnreachable)
	}
	reply, err := jsjson.Parse(jsstring.Decode(raw))
	values, ok := reply.([]any)
	if err != nil || !ok || len(values) > limit {
		return nil, migrationUnreadable()
	}
	return values, nil
}

type migrationSourceLibrary struct {
	id, name  string
	locations []string
}

func migrationUniqueText(values any, limit int, normalize func(any) string) []string {
	result := []string{}
	for _, value := range metadataArray(values, limit) {
		if text := normalize(value); text != "" && !slices.Contains(result, text) {
			result = append(result, text)
		}
	}
	slices.SortFunc(result, func(a, b string) int { return slices.Compare(jsstring.Units(a), jsstring.Units(b)) })
	return result
}

func (c jellyfinMetadataConfig) migrationLibraries(ctx context.Context) ([]migrationSourceLibrary, error) {
	values, err := c.migrationSourceList(ctx, "Library/VirtualFolders", 1048576, 100)
	if err != nil {
		return nil, err
	}
	out := make([]migrationSourceLibrary, 0, len(values))
	seen := map[string]bool{}
	for _, value := range values {
		id := jellyfinMetadataGUID(metadataField(value, "ItemId"))
		if id == "" || seen[id] {
			return nil, migrationUnreadable()
		}
		seen[id] = true
		name := jellyfinShortText(metadataField(value, "Name"), 120)
		if name == "" {
			name = "Library"
		}
		out = append(out, migrationSourceLibrary{id, name, migrationUniqueText(metadataField(value, "Locations"), 50, migrationSourcePath)})
	}
	return out, nil
}

type migrationPolicyFlags struct {
	Downloading string `json:"contentDownloading"`
	Hidden      string `json:"hidden"`
	LiveTV      string `json:"liveTvAccess"`
	Management  string `json:"liveTvManagement"`
	Playback    string `json:"mediaPlayback"`
	Remote      string `json:"remoteAccess"`
}

func migrationPolicyFlag(value any) string {
	if enabled, ok := value.(bool); ok {
		if enabled {
			return "on"
		}
		return "off"
	}
	return "unknown"
}

type migrationSourceUser struct {
	id, name                                                    string
	administrator, disabled, hasPassword                        bool
	maxRating, maxSubRating                                     *int64
	ratingInvalid                                               bool
	blockUnrated                                                []string
	policyKnown                                                 bool
	unsupported                                                 []string
	policy                                                      migrationPolicyFlags
	allLibraries                                                bool
	libraries                                                   []string
	audioLanguage, subtitleLanguage, subtitleMode, lastActivity *string
}

func migrationSourceLanguage(value any) *string {
	text := jellyfinShortText(value, 35)
	if !migrationLanguage.MatchString(text) {
		return nil
	}
	return &text
}

func (c jellyfinMetadataConfig) migrationUsers(ctx context.Context) ([]migrationSourceUser, error) {
	values, err := c.migrationSourceList(ctx, "Users", 4*1048576, 100)
	if err != nil {
		return nil, err
	}
	out := make([]migrationSourceUser, 0, len(values))
	seen := map[string]bool{}
	for _, value := range values {
		id := jellyfinMetadataGUID(metadataField(value, "Id"))
		name := jellyfinShortText(metadataField(value, "Name"), 100)
		if id == "" || name == "" || seen[id] {
			return nil, migrationUnreadable()
		}
		seen[id] = true
		policy := metadataField(value, "Policy")
		device := metadataField(value, "Configuration")
		rating := metadataField(policy, "MaxParentalRating")
		subrating := metadataField(policy, "MaxParentalSubRating")
		all, known := metadataField(policy, "EnableAllFolders").(bool)
		u := migrationSourceUser{
			id: id, name: name,
			administrator: migrationFlag(metadataField(policy, "IsAdministrator")),
			disabled:      migrationFlag(metadataField(policy, "IsDisabled")),
			hasPassword:   metadataField(value, "HasPassword") != false,
			maxRating:     migrationInt(rating, -metadataSafeInt, metadataSafeInt),
			maxSubRating:  migrationInt(subrating, -metadataSafeInt, metadataSafeInt),
			blockUnrated:  migrationUniqueText(metadataField(policy, "BlockUnratedItems"), 20, func(v any) string { return jellyfinShortText(v, 40) }),
			policyKnown:   known,
			policy: migrationPolicyFlags{
				Downloading: migrationPolicyFlag(metadataField(policy, "EnableContentDownloading")),
				Hidden:      migrationPolicyFlag(metadataField(policy, "IsHidden")),
				LiveTV:      migrationPolicyFlag(metadataField(policy, "EnableLiveTvAccess")),
				Management:  migrationPolicyFlag(metadataField(policy, "EnableLiveTvManagement")),
				Playback:    migrationPolicyFlag(metadataField(policy, "EnableMediaPlayback")),
				Remote:      migrationPolicyFlag(metadataField(policy, "EnableRemoteAccess")),
			},
			allLibraries:     all,
			libraries:        []string{},
			unsupported:      []string{},
			audioLanguage:    migrationSourceLanguage(metadataField(device, "AudioLanguagePreference")),
			subtitleLanguage: migrationSourceLanguage(metadataField(device, "SubtitleLanguagePreference")),
			subtitleMode:     migrationPtr(jellyfinShortText(metadataField(device, "SubtitleMode"), 20)),
			lastActivity:     migrationISOTime(metadataField(value, "LastActivityDate")),
		}
		u.ratingInvalid = rating != nil && u.maxRating == nil || subrating != nil && u.maxSubRating == nil
		if len(metadataArray(metadataField(policy, "BlockedTags"), 1)) != 0 || len(metadataArray(metadataField(policy, "AllowedTags"), 1)) != 0 {
			u.unsupported = append(u.unsupported, "tags")
		}
		if len(metadataArray(metadataField(policy, "AccessSchedules"), 1)) != 0 {
			u.unsupported = append(u.unsupported, "schedule")
		}
		if u.policy.Playback == "off" {
			u.unsupported = append(u.unsupported, "playback")
		}
		for _, folder := range metadataArray(metadataField(policy, "EnabledFolders"), 200) {
			if id := jellyfinMetadataGUID(folder); id != "" {
				u.libraries = append(u.libraries, id)
			}
		}
		out = append(out, u)
	}
	return out, nil
}

type migrationSourceState struct {
	id, itemType                     string
	played, favorite, likesMalformed bool
	position, plays                  int64
	last                             *string
	likes                            *bool
}

func (s migrationSourceState) hasViewingState() bool {
	return s.played || s.position > 0 || s.favorite
}

func (c jellyfinMetadataConfig) migrationUserState(ctx context.Context, user string, start int64) (int64, []migrationSourceState, error) {
	if !metadataReviewID.MatchString(user) {
		return 0, nil, api.Fail(500, jellyfinMetadataUnreadable)
	}
	reply, err := c.getJSON(ctx, "Users/"+user+"/Items",
		metadataParameter{"Recursive", "true"}, metadataParameter{"IncludeItemTypes", "Movie,Series,Episode"},
		metadataParameter{"SortBy", "SortName"}, metadataParameter{"SortOrder", "Ascending"},
		metadataParameter{"StartIndex", strconv.FormatInt(start, 10)}, metadataParameter{"Limit", strconv.Itoa(migrationUserStatePageSize)},
		metadataParameter{"EnableImages", "false"}, metadataParameter{"EnableUserData", "true"}, metadataParameter{"EnableTotalRecordCount", "true"})
	if err != nil {
		return 0, nil, err
	}
	total, items, err := migrationSourcePage(reply, migrationUserStatePageSize)
	if err != nil {
		return 0, nil, err
	}
	out := make([]migrationSourceState, 0, len(items))
	for _, item := range items {
		id := jellyfinMetadataGUID(metadataField(item, "Id"))
		itemType, _ := metadataField(item, "Type").(string)
		if id == "" || migrationKind(itemType) == "" {
			continue
		}
		data := metadataField(item, "UserData")
		likes := metadataField(data, "Likes")
		entry := migrationSourceState{
			id: id, itemType: itemType,
			played:   migrationFlag(metadataField(data, "Played")),
			favorite: migrationFlag(metadataField(data, "IsFavorite")),
			position: migrationIntOrZero(metadataField(data, "PlaybackPositionTicks"), migrationRuntimeLimit),
			plays:    migrationIntOrZero(metadataField(data, "PlayCount"), 1_000_000),
			last:     migrationISOTime(metadataField(data, "LastPlayedDate")),
		}
		if b, ok := likes.(bool); ok {
			entry.likes = &b
		} else {
			entry.likesMalformed = likes != nil
		}
		out = append(out, entry)
	}
	return total, out, nil
}
