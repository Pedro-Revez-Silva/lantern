package routes

import (
	"math"
	"regexp"
	"slices"
	"strconv"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
)

func metadataField(value any, key string) any {
	if object, ok := value.(*jsjson.Object); ok && object != nil {
		v, _ := object.Get(key)
		return v
	}
	return nil
}

func metadataArray(value any, maxLength int) []any {
	values, _ := value.([]any)
	return values[:min(len(values), maxLength)]
}

func metadataText(value any, maxLength int) string {
	text, ok := value.(string)
	if !ok {
		return ""
	}
	units := jsstring.Units(text)
	if len(units) <= maxLength {
		return text
	}
	return jsstring.FromUnits(units[:maxLength])
}

func metadataTruthy(value any) bool {
	switch v := value.(type) {
	case nil:
		return false
	case bool:
		return v
	case string:
		return v != ""
	case float64:
		return v != 0 && !math.IsNaN(v)
	}
	return true
}

func metadataFirst(a, b any) any {
	if metadataTruthy(a) {
		return a
	}
	return b
}

func metadataNumber(value any, fallback float64) float64 {
	if list, ok := value.([]any); ok {
		if len(list) == 0 {
			return fallback
		}
		if len(list) == 1 {
			switch item := list[0].(type) {
			case float64, string, []any:
				return metadataNumber(item, fallback)
			}
		}
		return fallback
	}
	number := api.Number(value)
	if number == 0 || math.IsNaN(number) {
		return fallback
	}
	return number
}

func metadataYear(value any) float64 {
	return metadataNumber(metadataText(value, 4), 0)
}

func metadataInt(value any, low, high int64) (int64, bool) {
	number, ok := value.(float64)
	if !ok || number < float64(low) || number > float64(high) || number != math.Trunc(number) {
		return 0, false
	}
	return int64(number), true
}

const metadataSafeInt = 1<<53 - 1

var (
	tmdbImagePath = regexp.MustCompile(`^/[a-zA-Z0-9_.-]+$`)
	tmdbRating    = regexp.MustCompile(`^(?:M/|M|TV-)?([0-9]{1,2})(?:\+|$)`)
	tmdbTrailer   = regexp.MustCompile(`^[A-Za-z0-9_-]{11}$`)
)

func metadataImage(value any, size string) string {
	if path, ok := value.(string); ok && tmdbImagePath.MatchString(path) {
		return "https://image.tmdb.org/t/p/" + size + path
	}
	return ""
}

func metadataMedia(kind string) string {
	if kind == "movie" {
		return "movie"
	}
	return "tv"
}

func metadataCertification(data any, kind, country string) (*string, *int64, error) {
	source, field := "release_dates", "certification"
	if kind == "series" {
		source, field = "content_ratings", "rating"
	}
	malformed := api.Fail(500, "Lantern could not complete this request.")
	results := metadataField(metadataField(data, source), "results")
	regions, ok := results.([]any)
	if !ok && results != nil {
		return nil, nil, malformed
	}
	var certs []any
	for _, region := range regions {
		if region == nil {
			return nil, nil, malformed
		}
		if metadataField(region, "iso_3166_1") != country {
			continue
		}
		if kind == "series" {
			certs = append(certs, region)
			continue
		}
		list := metadataField(region, "release_dates")
		certs, ok = list.([]any)
		if !ok && list != nil {
			return nil, nil, malformed
		}
		break
	}
	var label *string
	var age *int64
	for _, value := range certs {
		if value == nil {
			return nil, nil, malformed
		}
		text := metadataText(metadataField(value, field), 20)
		match := tmdbRating.FindStringSubmatch(text)
		if match == nil {
			continue
		}
		number, _ := strconv.ParseInt(match[1], 10, 64)
		if number <= 21 && (age == nil || number > *age) {
			age, label = &number, &text
		}
	}
	return label, age, nil
}

type metadataCast struct {
	Name      string `json:"name"`
	Character string `json:"character"`
}

type metadataDetails struct {
	ProviderID           any            `json:"providerId"`
	OriginalName         string         `json:"originalName"`
	OriginalLanguage     string         `json:"originalLanguage"`
	Certification        *string        `json:"certification"`
	CertificationCountry string         `json:"certificationCountry"`
	Tagline              string         `json:"tagline"`
	Status               string         `json:"status"`
	Cast                 []metadataCast `json:"cast"`
	Directors            []string       `json:"directors"`
	Trailer              *string        `json:"trailer"`
	RefreshedAt          string         `json:"refreshedAt"`
}

func buildMetadataDetails(data any, country string, label *string, now int64) metadataDetails {
	details := metadataDetails{
		ProviderID:       metadataField(data, "id"),
		OriginalName:     metadataText(metadataFirst(metadataField(data, "original_title"), metadataField(data, "original_name")), 300),
		OriginalLanguage: metadataText(metadataField(data, "original_language"), 20),
		Certification:    label, CertificationCountry: country,
		Tagline:     metadataText(metadataField(data, "tagline"), 500),
		Status:      metadataText(metadataField(data, "status"), 100),
		Cast:        []metadataCast{},
		Directors:   []string{},
		RefreshedAt: time.UnixMilli(now).UTC().Format("2006-01-02T15:04:05.000Z"),
	}
	credits := metadataField(data, "credits")
	for _, cast := range metadataArray(metadataField(credits, "cast"), 20) {
		details.Cast = append(details.Cast, metadataCast{
			Name: metadataText(metadataField(cast, "name"), 200), Character: metadataText(metadataField(cast, "character"), 200),
		})
	}
	for _, crew := range metadataArray(metadataField(credits, "crew"), math.MaxInt) {
		if metadataField(crew, "job") != "Director" {
			continue
		}
		name := metadataText(metadataField(crew, "name"), 200)
		if !slices.Contains(details.Directors, name) {
			details.Directors = append(details.Directors, name)
		}
		if len(details.Directors) == 10 {
			break
		}
	}
	for _, item := range metadataArray(metadataField(metadataField(data, "videos"), "results"), math.MaxInt) {
		if metadataField(item, "site") == "YouTube" && metadataField(item, "type") == "Trailer" && metadataField(item, "official") == true {
			if key, ok := metadataField(item, "key").(string); ok && tmdbTrailer.MatchString(key) {
				value := "https://www.youtube.com/watch?v=" + key
				details.Trailer = &value
				break
			}
		}
	}
	return details
}

func metadataGenres(data any) []string {
	genres := []string{}
	for _, genre := range metadataArray(metadataField(data, "genres"), 20) {
		if name := metadataText(metadataField(genre, "name"), 100); name != "" {
			genres = append(genres, name)
		}
	}
	return genres
}

type metadataSeason struct {
	number int64
	name   string
	count  int64
}

func metadataSeasons(data any) []metadataSeason {
	seasons := []metadataSeason{}
	for _, item := range metadataArray(metadataField(data, "seasons"), 101) {
		number, numberOK := metadataInt(metadataField(item, "season_number"), 0, 999)
		count, countOK := metadataInt(metadataField(item, "episode_count"), 0, metadataSafeInt)
		if !numberOK || !countOK {
			continue
		}
		name := metadataText(metadataField(item, "name"), 200)
		if name == "" {
			name = "Season " + strconv.FormatInt(number, 10)
		}
		seasons = append(seasons, metadataSeason{number: number, name: name, count: count})
	}
	return seasons
}
