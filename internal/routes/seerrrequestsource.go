package routes

import (
	"context"
	"math"
	"slices"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
)

const seerrReadPageSize = 50

var seerrRequestStatuses = []string{"", "pending", "approved", "declined", "failed", "completed"}
var seerrMediaStatuses = []string{"", "unknown", "pending", "processing", "partially-available", "available", "blocklisted", "deleted"}
var seerrUserKinds = []string{"", "plex", "local", "jellyfin", "emby"}

type seerrUserSource struct {
	ID             string  `json:"id"`
	Name           string  `json:"name"`
	Username       *string `json:"username"`
	JellyfinUserID *string `json:"jellyfinUserId"`
	Kind           string  `json:"kind"`
}

type seerrSeasonIntent struct {
	Season int    `json:"season"`
	Status string `json:"status"`
}

type seerrRequestSource struct {
	ID           string              `json:"id"`
	Kind         string              `json:"kind"`
	Status       string              `json:"status"`
	Quality      string              `json:"quality"`
	CreatedAt    string              `json:"createdAt"`
	UpdatedAt    string              `json:"updatedAt"`
	MediaID      string              `json:"mediaId"`
	TMDB         int                 `json:"tmdbId"`
	TVDB         *int                `json:"tvdbId"`
	IMDb         *string             `json:"imdbId"`
	Availability string              `json:"availability"`
	Seasons      []seerrSeasonIntent `json:"seasons"`
	RequestedBy  seerrUserSource     `json:"requestedBy"`
	ModifiedBy   *seerrUserSource    `json:"modifiedBy"`
}

type seerrRouteSource struct {
	canonical, digest, state string
}

type seerrUserPage struct {
	total, count, unreadable int
	users                    []seerrUserSource
}

type seerrRequestPage struct {
	total, count int
	requests     []seerrRequestSource
	unreadable   []string
	routes       map[string]seerrRouteSource
}

func seerrParseID(value any) (any, bool) {
	switch n := value.(type) {
	case float64:
		if id, valid := metadataInt(n, 1, math.MaxInt32); valid {
			return strconv.FormatInt(id, 10), true
		}
	case string:
		if seerrSourceID.MatchString(n) {
			return n, true
		}
	}
	return nil, false
}

func seerrRequestTime(value any) (any, bool) {
	text, valid := value.(string)
	if !valid || jsstring.CodePoints(text) > 40 {
		return nil, false
	}
	at, valid := jsdate.ParseSourceTimestamp(text)
	if !valid {
		return nil, false
	}
	iso, err := jsdate.ISOString(at)
	return iso, err == nil
}

func seerrIntegral(v any) (any, bool) { return api.Integer(-metadataSafeInt, metadataSafeInt)(v) }

var seerrSourceUserCheck = arrShape(
	arrField("id", seerrParseID),
	arrOptionalNull("displayName", api.Text()),
	arrOptionalNull("username", api.Text()),
	arrOptionalNull("jellyfinUsername", api.Text()),
	arrOptionalNull("plexUsername", api.Text()),
	arrOptionalNull("jellyfinUserId", api.Text()),
	arrOptionalNull("userType", seerrIntegral),
)

func seerrKind(names []string, n float64, fallback string) string {
	if n >= 1 && n < float64(len(names)) {
		return names[int(n)]
	}
	return fallback
}

func seerrSafeUserName(value string) string {
	if strings.Contains(value, "@") {
		return ""
	}
	return value
}

func seerrSourceUserOf(u any) seerrUserSource {
	user := seerrUserSource{ID: arrText(u, "id"), Kind: seerrKind(seerrUserKinds, arrNumber(u, "userType"), "other")}
	id := strings.ToLower(strings.ReplaceAll(arrText(u, "jellyfinUserId"), "-", ""))
	if jobID.MatchString(id) {
		user.JellyfinUserID = &id
	}
	for _, name := range []string{"displayName", "username", "jellyfinUsername", "plexUsername"} {
		if text := seerrSafeUserName(metadataText(arrValue(u, name), 200)); text != "" {
			user.Name = text
			break
		}
	}
	if user.Name == "" {
		user.Name = "Seerr person " + user.ID
	}
	for _, key := range []string{"username", "jellyfinUsername", "plexUsername"} {
		if text := metadataText(arrValue(u, key), 200); text != "" {
			if safe := seerrSafeUserName(text); safe != "" {
				user.Username = &safe
			}
			break
		}
	}
	return user
}

var seerrSourceRequestCheck = arrShape(
	arrField("id", seerrParseID),
	arrField("status", api.Integer(1, 5)),
	arrField("type", api.OneOf("movie", "tv")),
	arrOptionalNull("is4k", api.Boolean()),
	arrField("createdAt", seerrRequestTime),
	arrField("updatedAt", seerrRequestTime),
	arrField("media", arrShape(
		arrField("id", seerrParseID),
		arrField("tmdbId", api.Integer(1, math.MaxInt32)),
		arrOptionalNull("tvdbId", api.Integer(1, math.MaxInt32)),
		arrOptional("imdbId", seerrAny),
		arrField("mediaType", api.OneOf("movie", "tv")),
		arrOptionalNull("status", seerrIntegral),
		arrOptionalNull("status4k", seerrIntegral),
	)),
	arrOptionalNull("seasons", arrArray(arrShape(
		arrField("seasonNumber", api.Integer(0, 999)),
		arrField("status", api.Integer(1, 5)),
	), 200)),
	arrField("requestedBy", seerrSourceUserCheck),
	arrOptionalNull("modifiedBy", seerrSourceUserCheck),
)

func parseSeerrSourceRequest(raw any) *seerrRequestSource {
	data, valid := seerrSourceRequestCheck(raw)
	if !valid {
		return nil
	}
	media := arrValue(data, "media")
	kind := arrText(data, "type")
	if kind != arrText(media, "mediaType") {
		return nil
	}
	result := &seerrRequestSource{ID: arrText(data, "id"), Kind: "movie", Status: seerrRequestStatuses[int(arrNumber(data, "status"))],
		Quality: "standard", CreatedAt: arrText(data, "createdAt"), UpdatedAt: arrText(data, "updatedAt"), MediaID: arrText(media, "id"),
		TMDB: int(arrNumber(media, "tmdbId")), Seasons: []seerrSeasonIntent{}, RequestedBy: seerrSourceUserOf(arrValue(data, "requestedBy"))}
	status := "status"
	if arrFlag(data, "is4k") {
		result.Quality, status = "4k", "status4k"
	}
	result.Availability = seerrKind(seerrMediaStatuses, arrNumber(media, status), "unknown")
	if id := int(arrNumber(media, "tvdbId")); id != 0 {
		result.TVDB = &id
	}
	if id := arrText(media, "imdbId"); seerrIMDb.MatchString(id) {
		result.IMDb = &id
	}
	if by := arrValue(data, "modifiedBy"); by != nil {
		person := seerrSourceUserOf(by)
		result.ModifiedBy = &person
	}
	if kind == "tv" {
		result.Kind = "series"
		seasons := map[int]string{}
		for _, raw := range arrList(data, "seasons") {
			seasons[int(arrNumber(raw, "seasonNumber"))] = seerrRequestStatuses[int(arrNumber(raw, "status"))]
		}
		if len(seasons) == 0 {
			return nil
		}
		for season, status := range seasons {
			result.Seasons = append(result.Seasons, seerrSeasonIntent{season, status})
		}
		slices.SortFunc(result.Seasons, func(a, b seerrSeasonIntent) int { return a.Season - b.Season })
	}
	return result
}

func seerrRouteFolder(value any) (any, bool) {
	path, valid := value.(string)
	if !valid || len(jsstring.Units(path)) > 1024 || path == "" {
		return nil, false
	}
	for _, r := range path {
		if r <= 0x1f || (r >= 0x7f && r <= 0x9f) {
			return nil, false
		}
	}
	return path, true
}

func seerrRouteFact(raw *jsjson.Object, key string, check api.Check) *jsjson.Object {
	if raw == nil {
		return seerrObject("f", "absent")
	}
	entry, exists := raw.Get(key)
	if !exists {
		return seerrObject("f", "absent")
	}
	if entry == nil {
		return seerrObject("f", "unset")
	}
	value, valid := check(entry)
	if !valid {
		return seerrObject("f", "unreadable")
	}
	return seerrObject("f", "value", "v", value)
}

func seerrStoredRouteState(fields *jsjson.Object) string {
	recorded, incomplete := false, false
	for _, key := range fields.Keys() {
		field, _ := fields.Get(key)
		switch arrText(field, "f") {
		case "unreadable":
			return "malformed"
		case "value":
			recorded = true
		case "absent":
			incomplete = true
		}
	}
	if recorded {
		return "recorded"
	}
	if incomplete {
		return "incomplete"
	}
	return "no-choice"
}

func parseSeerrSourceRoute(raw any, kind string) seerrRouteSource {
	record, _ := raw.(*jsjson.Object)
	language := seerrObject("f", "not-applicable")
	if kind == "series" {
		language = seerrRouteFact(record, "languageProfileId", api.Integer(1, math.MaxInt32))
	}
	fields := seerrObject("serverId", seerrRouteFact(record, "serverId", api.Integer(0, math.MaxInt32)),
		"profileId", seerrRouteFact(record, "profileId", api.Integer(1, math.MaxInt32)),
		"rootFolder", seerrRouteFact(record, "rootFolder", seerrRouteFolder),
		"languageProfileId", language, "tags", seerrRouteFact(record, "tags", arrArray(api.Integer(0, math.MaxInt32), 100)))
	canonical := seerrJSON(seerrObject("v", 1, "kind", kind, "fields", fields))
	return seerrRouteSource{canonical, digestText(canonical), seerrStoredRouteState(fields)}
}

var seerrReadPageCheck = arrShape(
	arrField("pageInfo", arrShape(arrField("results", api.Integer(0, 10_000_000)))),
	arrField("results", arrArray(seerrAny, seerrReadPageSize)),
)

func (a *arrRoutes) sourceSeerrPage(ctx context.Context, config arrSeerrConfig, path, query string, skip int) (int, []any, error) {
	query = "?take=" + strconv.Itoa(seerrReadPageSize) + "&skip=" + strconv.Itoa(skip) + query
	raw, err := a.fetchSeerr(ctx, config, path, query, seerrPageBytes)
	if err != nil {
		return 0, nil, err
	}
	page, valid := seerrReadPageCheck(raw)
	if !valid {
		return 0, nil, api.Fail(502, seerrUnexpected)
	}
	return int(arrNumber(arrValue(page, "pageInfo"), "results")), arrList(page, "results"), nil
}

func (a *arrRoutes) sourceSeerrUsers(ctx context.Context, config arrSeerrConfig, skip int) (seerrUserPage, error) {
	total, results, err := a.sourceSeerrPage(ctx, config, "user", "&sort=created&sortDirection=asc", skip)
	page := seerrUserPage{total: total, count: len(results)}
	if err != nil {
		return page, err
	}
	for _, raw := range results {
		user, valid := seerrSourceUserCheck(raw)
		if !valid {
			page.unreadable++
			continue
		}
		page.users = append(page.users, seerrSourceUserOf(user))
	}
	return page, nil
}

func (a *arrRoutes) sourceSeerrRequests(ctx context.Context, config arrSeerrConfig, skip int) (seerrRequestPage, error) {
	total, results, err := a.sourceSeerrPage(ctx, config, "request", "&filter=all&sort=added&sortDirection=asc", skip)
	page := seerrRequestPage{total: total, count: len(results), routes: map[string]seerrRouteSource{}}
	if err != nil {
		return page, err
	}
	for _, raw := range results {
		if request := parseSeerrSourceRequest(raw); request != nil {
			page.requests = append(page.requests, *request)
			page.routes[request.ID] = parseSeerrSourceRoute(raw, request.Kind)
		} else if id, valid := seerrParseID(arrValue(raw, "id")); valid {
			page.unreadable = append(page.unreadable, id.(string))
		}
	}
	return page, nil
}

func (a *arrRoutes) sourceSeerrRequest(ctx context.Context, config arrSeerrConfig, id string) (string, *seerrRequestSource, seerrRouteSource, error) {
	raw, err := a.fetchSeerr(ctx, config, "request/"+id, "", seerrPageBytes)
	if err != nil || raw == nil {
		return "removed", nil, seerrRouteSource{}, err
	}
	request := parseSeerrSourceRequest(raw)
	if request == nil || request.ID != id {
		return "unreadable", nil, seerrRouteSource{}, nil
	}
	return "present", request, parseSeerrSourceRoute(raw, request.Kind), nil
}
