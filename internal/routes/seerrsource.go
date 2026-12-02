package routes

import (
	"context"
	"errors"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
)

const seerrPageBytes = 4 * 1024 * 1024
const seerrDetailBytes = 4 * 1024 * 1024

var seerrSourceID = regexp.MustCompile(`^[1-9][0-9]{0,9}$`)
var seerrSourcePath = regexp.MustCompile(`^(?:settings/(?:public|radarr|sonarr)|overrideRule|user|user/[1-9][0-9]{0,9}/watchlist|request|request/[1-9][0-9]{0,9}|(?:movie|tv)/[1-9][0-9]{0,9})$`)

type seerrSourceError struct {
	kind   string
	status any
	cause  error
}

func (e *seerrSourceError) Error() string { return e.cause.Error() }
func (e *seerrSourceError) Unwrap() error { return e.cause }

func seerrSourceFailure(kind string, status any, message string) error {
	return &seerrSourceError{kind: kind, status: status, cause: api.Fail(502, message)}
}

func (a *arrRoutes) fetchSeerr(ctx context.Context, config arrSeerrConfig, path, query string, limit int64) (any, error) {
	if !seerrSourcePath.MatchString(path) {
		return nil, api.Fail(500, seerrUnexpected)
	}
	address := config.base.scheme + "://" + config.base.host + config.base.path + "api/v1/" + path + query
	response, err := sendAcquisitionHTTP(ctx, a.http.client, http.MethodGet, address, "",
		"X-Api-Key", config.key, "Accept", "application/json")
	if err != nil {
		return nil, seerrSourceFailure("unreachable", nil, seerrUnreachable)
	}
	status := response.StatusCode
	switch status {
	case 301, 302, 303, 307, 308:
		response.Body.Close()
		return nil, seerrSourceFailure("unreachable", nil, seerrUnreachable)
	}
	marked := len(response.Header.Values("X-Pilot-Guard")) != 0
	if status == http.StatusNotFound && !marked {
		response.Body.Close()
		return nil, nil
	}
	if status < 200 || status >= 300 || marked {
		response.Body.Close()
		kind, message := "rejected", "Seerr could not answer this read. Try again shortly."
		switch {
		case marked:
			kind = "intermediary"
		case status == 401 || status == 403:
			kind = "refused"
		case status == 429:
			kind = "busy"
		case status >= 500 && status <= 599:
			kind = "server-error"
		}
		if status == 401 || status == 403 {
			message = "Seerr refused Lantern’s key. Check the Seerr import API key in the server settings."
		}
		return nil, seerrSourceFailure(kind, status, message)
	}
	raw, err := downloadBounded(response, limit)
	if err != nil {
		message := seerrUnexpected
		if errors.As(err, new(*api.Error)) {
			message = "Seerr sent more data than Lantern accepts for one read."
		}
		return nil, seerrSourceFailure("unexpected", status, message)
	}
	value, err := jsjson.Parse(jsstring.Decode(raw))
	if err != nil {
		return nil, seerrSourceFailure("unexpected", status, seerrUnexpected)
	}
	return value, nil
}

func (a *arrRoutes) sourceSeerrInstance(ctx context.Context, config arrSeerrConfig) (instance, name string, err error) {
	value, err := a.seerrRead(ctx, config, "settings/public", seerrPageBytes, arrShape(
		arrField("plexClientIdentifier", api.Text(api.Length(0, 64))),
		arrOptionalNull("applicationTitle", api.Text(api.Length(0, 200))),
	), false)
	if err != nil {
		return "", "", err
	}
	name = jsstring.Trim(arrText(value, "applicationTitle"))
	if name == "" {
		name = "Seerr"
	}
	return strings.ToLower(arrText(value, "plexClientIdentifier")), name, nil
}

type seerrWatchItem struct {
	kind string
	id   int
}

type seerrWatchPage struct {
	page, pages, total, unreadable int
	plex                           bool
	items                          []seerrWatchItem
}

func seerrAny(v any) (any, bool) { return v, true }

var seerrWatchPageCheck = arrShape(
	arrField("page", api.Integer(1, metadataSafeInt)),
	arrField("totalPages", api.Integer(0, metadataSafeInt)),
	arrField("totalResults", api.Integer(0, metadataSafeInt)),
	arrField("results", arrArray(seerrAny, 200)),
)
var seerrWatchItemCheck = arrShape(
	arrField("tmdbId", api.Integer(1, math.MaxInt32)),
	arrField("mediaType", api.OneOf("movie", "tv")),
)

func (a *arrRoutes) sourceSeerrWatchlist(ctx context.Context, config arrSeerrConfig, user string, page int) (*seerrWatchPage, error) {
	if !seerrSourceID.MatchString(user) || page < 1 || page > 1000 {
		return nil, api.Fail(500, seerrUnexpected)
	}
	raw, err := a.fetchSeerr(ctx, config, "user/"+user+"/watchlist", "?page="+strconv.Itoa(page), seerrPageBytes)
	if err != nil || raw == nil {
		return nil, err
	}
	value, valid := seerrWatchPageCheck(raw)
	if !valid {
		return nil, api.Fail(502, seerrUnexpected)
	}
	result := &seerrWatchPage{
		page: int(arrNumber(value, "page")), pages: int(arrNumber(value, "totalPages")),
		total: int(arrNumber(value, "totalResults")),
	}
	for _, entry := range arrList(value, "results") {
		switch obj := entry.(type) {
		case *jsjson.Object:
			_, created := obj.Get("createdAt")
			result.plex = result.plex || !created
		case []any:
			result.plex = true
		}
		item, valid := seerrWatchItemCheck(entry)
		if !valid {
			result.unreadable++
			continue
		}
		kind := "movie"
		if arrText(item, "mediaType") == "tv" {
			kind = "series"
		}
		result.items = append(result.items, seerrWatchItem{kind, int(arrNumber(item, "tmdbId"))})
	}
	return result, nil
}
