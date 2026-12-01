package routes

import (
	"context"
	"errors"
	"math"
	"net"
	"net/http"
	"regexp"
	"slices"
	"syscall"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
)

const arrResponseLimit = 4194304

var (
	arrInt          = api.Integer(-(1<<53)+1, (1<<53)-1)
	arrNonnegative  = api.Integer(0, (1<<53)-1)
	arrBool         = api.Boolean()
	arrPath         = api.Text(api.Length(0, 4096))
	arrRequiredPath = api.Text(api.Length(1, 4096))
	arrStatusText   = api.Text(api.Length(0, 40))
	arrDuplicate    = regexp.MustCompile(`(?i)already been added`)
)

func arrFinite(value any) (any, bool) {
	n, ok := value.(float64)
	return n, ok && !math.IsNaN(n) && !math.IsInf(n, 0)
}

func arrAny(value any) (any, bool) { return value, true }

func arrPreserveObject(fields ...api.Field) api.Check {
	return func(value any) (any, bool) {
		parsed, err := api.Shape(value, fields...)
		if err != nil {
			return nil, false
		}
		object := value.(*jsjson.Object)
		for _, key := range object.Keys() {
			if _, found := parsed.Get(key); !found {
				extra, _ := object.Get(key)
				parsed.Set(key, extra)
			}
		}
		return parsed, true
	}
}

func arrQualityItem(value any) (any, bool) {
	return arrShape(
		arrOptionalNull("allowed", arrBool),
		arrOptionalNull("quality", arrPreserveObject(arrOptionalNull("resolution", arrInt))),
		arrOptionalNull("items", arrArray(arrQualityItem, math.MaxInt)),
	)(value)
}

var (
	arrSystemStatus = arrShape(
		arrField("appName", api.Text()),
		arrOptionalNull("instanceName", api.Text()),
		arrField("version", api.Text()),
		arrOptionalNull("urlBase", api.Text()),
	)
	arrQualityProfiles = arrArray(arrShape(
		arrField("id", arrInt),
		arrField("name", api.Text()),
		arrField("upgradeAllowed", arrBool),
		arrOptionalNull("cutoff", arrInt),
		arrOptionalNull("minFormatScore", arrInt),
		arrOptionalNull("cutoffFormatScore", arrInt),
		arrField("items", arrArray(arrQualityItem, 200)),
		arrOptionalNull("formatItems", arrArray(arrShape(arrField("format", arrInt), arrField("score", arrInt)), 500)),
		arrOptionalNull("language", arrPreserveObject(arrField("id", arrInt))),
	), 200)
	arrRootFolders   = arrArray(arrShape(arrField("id", arrInt), arrField("path", arrRequiredPath)), 100)
	arrTags          = arrArray(arrShape(arrField("id", arrInt), arrField("label", api.Text(api.Length(0, 200)))), 1000)
	arrCustomFormats = arrArray(arrShape(
		arrField("id", arrInt),
		arrField("name", api.Text(api.Length(0, 200))),
		arrField("specifications", arrArray(arrShape(
			arrField("implementation", api.Text(api.Length(0, 100))),
			arrField("negate", arrBool),
			arrField("required", arrBool),
			arrOptionalNull("fields", arrArray(arrShape(
				arrField("name", api.Text(api.Length(0, 100))),
				arrOptional("value", arrAny),
			), 20)),
		), 50)),
	), 1000)
	arrMovie = arrShape(
		arrField("id", arrInt),
		arrField("tmdbId", arrInt),
		arrOptionalNull("title", api.Text(api.Length(0, 500))),
		arrField("monitored", arrBool),
		arrOptionalNull("hasFile", arrBool),
		arrField("qualityProfileId", arrInt),
		arrOptionalNull("rootFolderPath", arrPath),
		arrOptionalNull("path", arrPath),
		arrOptionalNull("tags", arrArray(arrInt, 200)),
	)
	arrMovieFiles = arrArray(arrShape(
		arrField("id", arrInt),
		arrField("movieId", arrInt),
		arrField("path", arrRequiredPath),
		arrField("size", arrNonnegative),
	), 20)
	arrSeasons = arrArray(arrPreserveObject(
		arrField("seasonNumber", arrInt),
		arrField("monitored", arrBool),
	), 500)
	arrSeriesRecord = arrShape(
		arrField("id", arrInt),
		arrField("tvdbId", arrInt),
		arrOptionalNull("tmdbId", arrInt),
		arrOptionalNull("title", api.Text(api.Length(0, 500))),
		arrField("monitored", arrBool),
		arrOptionalNull("monitorNewItems", arrStatusText),
		arrField("qualityProfileId", arrInt),
		arrField("seriesType", arrStatusText),
		arrOptionalNull("seasonFolder", arrBool),
		arrOptionalNull("path", arrPath),
		arrOptionalNull("tags", arrArray(arrInt, 200)),
		arrField("seasons", arrSeasons),
		arrOptionalNull("addOptions", arrAny),
	)
	arrSeriesLookup = arrArray(arrShape(
		arrField("tvdbId", arrInt),
		arrOptionalNull("tmdbId", arrInt),
		arrField("title", api.Text(api.Length(0, 500))),
		arrOptionalNull("seriesType", arrStatusText),
		arrField("seasons", arrSeasons),
		arrOptionalNull("id", arrInt),
	), 20)
	arrEpisodes = arrArray(arrShape(
		arrField("id", arrInt),
		arrField("seriesId", arrInt),
		arrField("tvdbId", arrInt),
		arrField("episodeFileId", arrInt),
		arrField("seasonNumber", arrInt),
		arrField("episodeNumber", arrInt),
		arrOptionalNull("airDateUtc", arrStatusText),
		arrOptionalNull("lastSearchTime", arrStatusText),
		arrField("hasFile", arrBool),
		arrField("monitored", arrBool),
	), 5000)
	arrEpisodeFiles = arrArray(arrShape(
		arrField("id", arrInt),
		arrField("seriesId", arrInt),
		arrField("seasonNumber", arrInt),
		arrField("path", arrRequiredPath),
		arrField("size", arrNonnegative),
	), 5000)
	arrCommand = arrShape(
		arrField("id", arrInt),
		arrField("name", api.Text(api.Length(0, 100))),
		arrOptionalNull("status", arrStatusText),
		arrOptionalNull("body", arrPreserveObject(arrOptionalNull("episodeIds", arrArray(arrInt, 1000)))),
	)
	arrCommands    = arrArray(arrCommand, 1000)
	arrMovieQueue  = arrQueueSchema(200, "movieId")
	arrSeriesQueue = arrQueueSchema(1000, "seriesId", "episodeId")
)

func arrQueueSchema(limit int, keys ...string) api.Check {
	fields := make([]api.Field, 0, len(keys)+5)
	for _, key := range keys {
		fields = append(fields, arrOptionalNull(key, arrInt))
	}
	fields = append(fields,
		arrOptionalNull("size", arrFinite),
		arrOptionalNull("sizeleft", arrFinite),
		arrOptionalNull("status", arrStatusText),
		arrOptionalNull("trackedDownloadState", arrStatusText),
		arrOptionalNull("trackedDownloadStatus", arrStatusText),
	)
	return arrShape(arrField("records", arrArray(arrShape(fields...), limit)))
}

type arrHTTP struct{ client *http.Client }

func (h arrHTTP) send(ctx context.Context, target arrTarget, key, path, method, body string) (*http.Response, error) {
	headers := []string{"X-Api-Key", key, "Accept", "application/json"}
	if body != "" {
		headers = append(headers, "Content-Type", "application/json")
	}
	return sendAcquisitionHTTP(ctx, h.client, method, target.base.scheme+"://"+target.base.host+target.base.path+"api/v3/"+path, body, headers...)
}

func arrBounded(response *http.Response, limit int64) ([]byte, error) {
	if response.ContentLength > limit || response.Header.Get("Content-Encoding") == "" {
		return downloadBounded(response, limit)
	}
	defer response.Body.Close()
	data, err := readMetadataBody(response, limit)
	if errors.Is(err, errMetadataOversize) {
		return nil, api.Fail(502, "The acquisition service response is too large.")
	}
	return data, err
}

func (h arrHTTP) read(ctx context.Context, target arrTarget, path string, check api.Check) (any, error) {
	key, err := target.key()
	if err != nil {
		return nil, err
	}
	response, err := h.send(ctx, target, key, path, http.MethodGet, "")
	if err != nil {
		return nil, api.Fail(502, target.name()+" could not be reached. Nothing was changed.")
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		response.Body.Close()
		return nil, api.Fail(502, target.name()+" could not answer this read. Try again shortly.")
	}
	invalid := target.name() + " returned an unexpected answer."
	raw, err := arrBounded(response, arrResponseLimit)
	if err != nil {
		var failure *api.Error
		if errors.As(err, &failure) {
			return nil, err
		}
		return nil, api.Fail(502, invalid)
	}
	value, err := downloadParse(raw, invalid)
	if err != nil {
		return nil, err
	}
	result, ok := check(value)
	if !ok {
		return nil, api.Fail(502, invalid)
	}
	return result, nil
}

type arrWriteCheck struct {
	status            int
	schema            api.Check
	validate          func(any) bool
	duplicateProperty string
	acceptDuplicate   bool
}

type arrWriteOutcome struct {
	kind  string
	value any
}

func (h arrHTTP) write(ctx context.Context, target arrTarget, key, path, method string, body any, accept arrWriteCheck) arrWriteOutcome {
	encoded, err := jsjson.Marshal(body)
	if err != nil {
		return arrWriteOutcome{kind: "not-sent"}
	}
	response, err := h.send(ctx, target, key, path, method, string(encoded))
	if err != nil {
		var dns *net.DNSError
		if errors.Is(err, syscall.ECONNREFUSED) || errors.As(err, &dns) && (dns.IsNotFound || dns.IsTemporary) {
			return arrWriteOutcome{kind: "not-sent"}
		}
		return arrWriteOutcome{kind: "unknown"}
	}
	status := response.StatusCode
	raw, err := arrBounded(response, arrResponseLimit)
	if err != nil {
		if status == accept.status || status >= 500 {
			return arrWriteOutcome{kind: "unknown"}
		}
		return arrWriteOutcome{kind: "rejected"}
	}
	if status == accept.status {
		value, err := jsjson.Parse(jsstring.Decode(raw))
		if err == nil {
			if parsed, ok := accept.schema(value); ok && (accept.validate == nil || accept.validate(parsed)) {
				return arrWriteOutcome{kind: "created", value: parsed}
			}
		}
		return arrWriteOutcome{kind: "unknown"}
	}
	if status == 400 && accept.acceptDuplicate {
		value, _ := jsjson.Parse(jsstring.Decode(raw))
		items, _ := value.([]any)
		for _, item := range items {
			if (accept.duplicateProperty == "" || arrText(item, "propertyName") == accept.duplicateProperty) &&
				arrDuplicate.MatchString(arrText(item, "errorMessage")) {
				return arrWriteOutcome{kind: "exists"}
			}
		}
	}
	if slices.Contains([]int{400, 401, 403, 404, 405, 409, 415, 422}, status) {
		return arrWriteOutcome{kind: "rejected"}
	}
	return arrWriteOutcome{kind: "unknown"}
}
