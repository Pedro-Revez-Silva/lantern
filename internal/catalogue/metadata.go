package catalogue

import (
	"math"
	"regexp"
	"time"

	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
)

type castMember struct {
	Name      string `json:"name"`
	Character string `json:"character"`
}

type Metadata struct {
	ProviderID           float64      `json:"providerId"`
	OriginalName         string       `json:"originalName"`
	OriginalLanguage     string       `json:"originalLanguage"`
	Certification        any          `json:"certification"`
	CertificationCountry string       `json:"certificationCountry"`
	Tagline              string       `json:"tagline"`
	Status               string       `json:"status"`
	Cast                 []castMember `json:"cast"`
	Directors            []string     `json:"directors"`
	Trailer              any          `json:"trailer"`
	RefreshedAt          string       `json:"refreshedAt"`
}

var trailer = regexp.MustCompile(`^https://www\.youtube\.com/watch\?v=[\w-]{11}$`)

func sliceUnits(value any, max int) string {
	text, ok := value.(string)
	if !ok {
		return ""
	}
	units := jsstring.Units(text)
	if len(units) <= max {
		return text
	}
	return jsstring.FromUnits(units[:max])
}

func metadataRecord(row media.Row) any {
	if row == nil {
		return nil
	}
	id, ok := js(row, "provider_id").(float64)
	if !ok || id != math.Trunc(id) || math.Abs(id) > 1<<53-1 || id < 1 {
		return nil
	}
	var value any
	if details, ok := js(row, "details").(string); ok {
		value, _ = jsjson.Parse(details)
	}
	data, _ := value.(*jsjson.Object)
	if data == nil {
		data = jsjson.NewObject()
	}
	field := func(name string) any {
		v, _ := data.Get(name)
		return v
	}
	record := Metadata{
		ProviderID:           id,
		OriginalName:         sliceUnits(field("originalName"), 300),
		OriginalLanguage:     sliceUnits(field("originalLanguage"), 20),
		Certification:        nil,
		CertificationCountry: sliceUnits(field("certificationCountry"), 20),
		Tagline:              sliceUnits(field("tagline"), 500),
		Status:               sliceUnits(field("status"), 100),
		Cast:                 []castMember{},
		Directors:            []string{},
	}
	if certification := sliceUnits(field("certification"), 20); certification != "" {
		record.Certification = certification
	}
	if list, ok := field("cast").([]any); ok {
		for _, person := range list {
			object, ok := person.(*jsjson.Object)
			if !ok {
				continue
			}
			name, _ := object.Get("name")
			character, _ := object.Get("character")
			if text := sliceUnits(name, 200); text != "" {
				record.Cast = append(record.Cast, castMember{Name: text, Character: sliceUnits(character, 200)})
			}
		}
		if len(record.Cast) > 20 {
			record.Cast = record.Cast[:20]
		}
	}
	if list, ok := field("directors").([]any); ok {
		for _, name := range list {
			if text, ok := name.(string); ok && text != "" {
				record.Directors = append(record.Directors, sliceUnits(text, 200))
			}
		}
		if len(record.Directors) > 10 {
			record.Directors = record.Directors[:10]
		}
	}
	if text, ok := field("trailer").(string); ok && trailer.MatchString(text) {
		record.Trailer = text
	}
	if text, ok := field("refreshedAt").(string); ok && dateParses(text) {
		record.RefreshedAt = text
	}
	return record
}

var isoDate = regexp.MustCompile(`^([+-]\d{6}|\d{4})(?:-(\d{2})(?:-(\d{2}))?)?(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$`)

func dateParses(text string) bool {
	match := isoDate.FindStringSubmatch(text)
	if match == nil || match[1] == "-000000" {
		return false
	}
	number := func(i int, fallback int) int {
		if match[i] == "" {
			return fallback
		}
		value := 0
		for _, c := range match[i] {
			value = value*10 + int(c-'0')
		}
		return value
	}
	month, day, hour, minute, second := number(2, 1), number(3, 1), number(4, 0), number(5, 0), number(6, 0)
	if month < 1 || month > 12 || day < 1 || day > time.Date(2000, time.Month(month)+1, 0, 0, 0, 0, 0, time.UTC).Day() && !(month == 2 && day == 29) {
		return false
	}
	if hour > 24 || minute > 59 || second > 59 || (hour == 24 && (minute != 0 || second != 0)) {
		return false
	}
	return true
}
