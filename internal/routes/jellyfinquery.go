package routes

import (
	"math"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
)

type jellyfinQuery struct {
	values map[string]string
	first  map[string]string
	token  string
}

func newJellyfinQuery(pairs [][2]string) jellyfinQuery {
	result := jellyfinQuery{values: map[string]string{}, first: map[string]string{}}
	tokenRead := false
	for _, pair := range pairs {
		key, value := jsunicode.ToLower(pair[0]), pair[1]
		if !tokenRead && (key == "api_key" || key == "apikey") {
			result.token, tokenRead = value, true
		}
		if previous, found := result.values[key]; found {
			result.values[key] = previous + "," + value
		} else {
			result.first[key] = value
			result.values[key] = value
		}
	}
	return result
}

func (q jellyfinQuery) text(key string) string {
	return q.values[strings.ToLower(key)]
}

func (q jellyfinQuery) list(key string) []string {
	var values []string
	text := q.text(key)
	for _, value := range strings.FieldsFunc(text, func(r rune) bool { return r == ',' || r == '|' }) {
		if trimmed := jsstring.Trim(value); trimmed != "" {
			values = append(values, trimmed)
		}
	}
	return values
}

func (q jellyfinQuery) number(key string, fallback float64) (float64, error) {
	text := q.text(key)
	if text == "" {
		return fallback, nil
	}
	value := api.Number(text)
	if math.IsNaN(value) || math.IsInf(value, 0) {
		return 0, api.Fail(400, key+" must be a number.")
	}
	return value, nil
}
