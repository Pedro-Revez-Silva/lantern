package api

import (
	"net/http"
	"strings"
	"unicode/utf8"

	"lantern/internal/jsstring"
)

func header(r *http.Request, name string) (string, bool) {
	values := r.Header.Values(name)
	if len(values) == 0 {
		return "", false
	}
	separator := ", "
	if strings.EqualFold(name, "Cookie") {
		separator = "; "
	}
	return latin1(strings.Join(values, separator)), true
}

func cookie(r *http.Request, name string) (string, bool) {
	jar, ok := header(r, "Cookie")
	if !ok {
		return "", false
	}
	for _, part := range strings.Split(jar, ";") {
		if value, found := strings.CutPrefix(jsstring.Trim(part), name+"="); found {
			return value, true
		}
	}
	return "", false
}

func searchParam(r *http.Request, name string) (string, bool) {
	query, _, _ := strings.Cut(r.URL.RawQuery, "#")
	for _, pair := range strings.Split(latin1(query), "&") {
		if pair == "" {
			continue
		}
		key, value, _ := strings.Cut(pair, "=")
		if formDecode(key) == name {
			return formDecode(value), true
		}
	}
	return "", false
}

func searchPairs(r *http.Request) [][2]string {
	query, _, _ := strings.Cut(r.URL.RawQuery, "#")
	var pairs [][2]string
	for _, pair := range strings.Split(latin1(query), "&") {
		if pair == "" {
			continue
		}
		key, value, _ := strings.Cut(pair, "=")
		pairs = append(pairs, [2]string{formDecode(key), formDecode(value)})
	}
	return pairs
}

func (r *Request) SearchPairs() [][2]string {
	return searchPairs(r.HTTP)
}

func (r *Request) SearchValues(name string) []string {
	var values []string
	for _, pair := range searchPairs(r.HTTP) {
		if pair[0] == name {
			values = append(values, pair[1])
		}
	}
	return values
}

func (r *Request) SearchSize() int {
	return len(searchPairs(r.HTTP))
}

func (r *Request) SearchEntries() map[string]string {
	entries := map[string]string{}
	for _, pair := range searchPairs(r.HTTP) {
		entries[pair[0]] = pair[1]
	}
	return entries
}

func latin1(raw string) string {
	for i := 0; i < len(raw); i++ {
		if raw[i] >= utf8.RuneSelf {
			var out strings.Builder
			for j := 0; j < len(raw); j++ {
				out.WriteRune(rune(raw[j]))
			}
			return out.String()
		}
	}
	return raw
}

func formDecode(raw string) string {
	decoded := make([]byte, 0, len(raw))
	for i := 0; i < len(raw); i++ {
		switch c := raw[i]; {
		case c == '+':
			decoded = append(decoded, ' ')
		case c == '%' && i+2 < len(raw) && isHex(raw[i+1]) && isHex(raw[i+2]):
			decoded = append(decoded, unhex(raw[i+1])<<4|unhex(raw[i+2]))
			i += 2
		default:
			decoded = append(decoded, c)
		}
	}
	return jsstring.Decode(decoded)
}

func isHex(c byte) bool {
	return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
}

func unhex(c byte) byte {
	switch {
	case c >= 'a':
		return c - 'a' + 10
	case c >= 'A':
		return c - 'A' + 10
	}
	return c - '0'
}

type QueryPair struct {
	Key, Value string
}

func (r *Request) QueryPairs() []QueryPair {
	query, _, _ := strings.Cut(r.HTTP.URL.RawQuery, "#")
	var pairs []QueryPair
	for _, pair := range strings.Split(latin1(query), "&") {
		if pair == "" {
			continue
		}
		key, value, _ := strings.Cut(pair, "=")
		pairs = append(pairs, QueryPair{formDecode(key), formDecode(value)})
	}
	return pairs
}
