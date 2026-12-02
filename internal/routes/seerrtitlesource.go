package routes

import (
	"context"
	"math"
	"regexp"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
)

var seerrIMDb = regexp.MustCompile(`^tt[0-9]{1,12}$`)
var seerrIMDbCase = regexp.MustCompile(`(?i)^tt[0-9]{1,12}$`)

func seerrFinite(v any) (any, bool) {
	n, ok := v.(float64)
	return v, ok && !math.IsNaN(n) && !math.IsInf(n, 0)
}

var seerrTitleCheck = arrShape(
	arrField("id", api.Integer(1, metadataSafeInt)),
	arrOptionalNull("adult", api.Boolean()),
	arrOptionalNull("title", api.Text(api.Length(0, 300))),
	arrOptionalNull("name", api.Text(api.Length(0, 300))),
	arrOptionalNull("originalTitle", api.Text(api.Length(0, 300))),
	arrOptionalNull("originalName", api.Text(api.Length(0, 300))),
	arrOptionalNull("originalLanguage", api.Text(api.Length(0, 20))),
	arrOptionalNull("overview", api.Text(api.Length(0, 4000))),
	arrOptionalNull("tagline", api.Text(api.Length(0, 500))),
	arrOptionalNull("status", api.Text(api.Length(0, 100))),
	arrOptionalNull("releaseDate", api.Text(api.Length(0, 20))),
	arrOptionalNull("firstAirDate", api.Text(api.Length(0, 20))),
	arrOptionalNull("runtime", seerrFinite),
	arrOptionalNull("posterPath", api.Text(api.Length(0, 200))),
	arrOptionalNull("backdropPath", api.Text(api.Length(0, 200))),
	arrOptionalNull("genres", arrArray(arrShape(arrField("name", api.Text(api.Length(0, 100)))), 20)),
	arrOptionalNull("releases", arrShape(arrField("results", arrArray(arrShape(
		arrField("iso_3166_1", api.Text(api.Length(0, 4))),
		arrField("release_dates", arrArray(arrShape(arrOptionalNull("certification", api.Text(api.Length(0, 20)))), 50)),
	), 300)))),
	arrOptionalNull("contentRatings", arrShape(arrField("results", arrArray(arrShape(
		arrField("iso_3166_1", api.Text(api.Length(0, 4))),
		arrOptionalNull("rating", api.Text(api.Length(0, 20))),
	), 300)))),
	arrOptionalNull("seasons", arrArray(arrShape(
		arrField("seasonNumber", api.Integer(0, 999)),
		arrField("episodeCount", api.Integer(0, 10000)),
		arrOptionalNull("name", api.Text(api.Length(0, 200))),
	), 101)),
	arrOptionalNull("externalIds", arrShape(
		arrOptionalNull("imdbId", seerrAny),
		arrOptionalNull("tvdbId", seerrAny),
	)),
)

type seerrTitleDescription struct {
	state    string
	provider *jsjson.Object
	imdb     any
	tvdb     any
}

func (a *arrRoutes) sourceSeerrTitle(ctx context.Context, config arrSeerrConfig, kind string, id int, forWatchlist bool) (seerrTitleDescription, error) {
	out := seerrTitleDescription{state: "missing"}
	raw, err := a.fetchSeerr(ctx, config, metadataMedia(kind)+"/"+strconv.Itoa(id), "", seerrDetailBytes)
	if err != nil || raw == nil {
		return out, err
	}
	out.state = "unreadable"
	title, valid := seerrTitleCheck(raw)
	if !valid || arrNumber(title, "id") != float64(id) {
		return out, nil
	}
	provider := seerrTitleProvider(title)
	if forWatchlist {
		if watchDescriptorName(kind, provider) == "" {
			return out, nil
		}
		seen := map[float64]bool{}
		for _, season := range arrList(title, "seasons") {
			number := arrNumber(season, "seasonNumber")
			if seen[number] {
				return out, nil
			}
			seen[number] = true
		}
	}
	out.state, out.provider = "described", provider
	ids := arrValue(title, "externalIds")
	if imdb := arrText(ids, "imdbId"); seerrIMDbCase.MatchString(imdb) {
		out.imdb = strings.ToLower(imdb)
	}
	if tvdb, ok := metadataInt(arrValue(ids, "tvdbId"), 1, math.MaxInt32); ok && kind == "series" {
		out.tvdb = tvdb
	}
	return out, nil
}

func seerrObject(entries ...any) *jsjson.Object {
	obj := jsjson.NewObject()
	for i := 0; i < len(entries); i += 2 {
		obj.Set(entries[i].(string), entries[i+1])
	}
	return obj
}

func seerrTitleProvider(title any) *jsjson.Object {
	provider := seerrObject("id", arrValue(title, "id"), "adult", arrFlag(title, "adult"))
	for _, keys := range [][2]string{{"title", "title"}, {"name", "name"}, {"originalTitle", "original_title"},
		{"originalName", "original_name"}, {"originalLanguage", "original_language"}} {
		if val := arrValue(title, keys[0]); val != nil {
			provider.Set(keys[1], val)
		}
	}
	for _, key := range []string{"overview", "tagline", "status"} {
		provider.Set(key, arrText(title, key))
	}
	for _, keys := range [][2]string{{"releaseDate", "release_date"}, {"firstAirDate", "first_air_date"},
		{"runtime", "runtime"}, {"posterPath", "poster_path"}, {"backdropPath", "backdrop_path"}} {
		if val := arrValue(title, keys[0]); val != nil {
			provider.Set(keys[1], val)
		}
	}
	genres := arrList(title, "genres")
	provider.Set("genres", append([]any{}, genres...))
	releases, ratings, seasons := []any{}, []any{}, []any{}
	for _, release := range arrList(arrValue(title, "releases"), "results") {
		dates := []any{}
		for _, date := range arrList(release, "release_dates") {
			dates = append(dates, seerrObject("certification", arrText(date, "certification")))
		}
		releases = append(releases, seerrObject("iso_3166_1", arrText(release, "iso_3166_1"), "release_dates", dates))
	}
	for _, rating := range arrList(arrValue(title, "contentRatings"), "results") {
		ratings = append(ratings, seerrObject("iso_3166_1", arrText(rating, "iso_3166_1"), "rating", arrText(rating, "rating")))
	}
	for _, season := range arrList(title, "seasons") {
		seasons = append(seasons, seerrObject("season_number", arrValue(season, "seasonNumber"),
			"episode_count", arrValue(season, "episodeCount"), "name", arrText(season, "name")))
	}
	provider.Set("release_dates", seerrObject("results", releases))
	provider.Set("content_ratings", seerrObject("results", ratings))
	provider.Set("seasons", seasons)
	ids := jsjson.NewObject()
	if imdb := arrText(arrValue(title, "externalIds"), "imdbId"); seerrIMDb.MatchString(imdb) {
		ids.Set("imdb_id", imdb)
	}
	provider.Set("external_ids", ids)
	return provider
}
