package catalogue

import (
	"fmt"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"math"
	"regexp"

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

func metadataRecord(row media.Row) (any, error) {
	if row == nil {
		return nil, nil
	}
	id, ok := js(row, "provider_id").(float64)
	if !ok || id != math.Trunc(id) || math.Abs(id) > 1<<53-1 || id < 1 {
		return nil, nil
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
	} else if ok && !jsdate.Known(text) {
		return nil, ErrUnprovenDate
	}
	return record, nil
}

func (m *Model) CheckMetadataDates(titles []media.Row) error {
	if len(titles) == 0 {
		return nil
	}
	rows, err := m.keyed(`SELECT title_id,provider_id,details FROM title_metadata
		WHERE title_id IN (SELECT value FROM json_each(?))`, "title_id", columnValues(titles, "id"))
	if err != nil {
		return err
	}
	for _, row := range rows {
		if _, err := metadataRecord(row); err != nil {
			return err
		}
	}
	return nil
}

var ErrUnprovenDate = fmt.Errorf("catalogue: a stored metadata refreshedAt date: %w", api.ErrUnproven)

func dateParses(text string) bool {
	_, finite := jsdate.Parse(text)
	return finite
}
