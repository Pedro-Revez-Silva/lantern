package frontdoor

import (
	"net/http"
	"strings"
)

func nodePathname(r *http.Request) string {
	segments := strings.Split(strings.TrimPrefix(r.URL.EscapedPath(), "/"), "/")
	var kept []string
	for i, segment := range segments {
		last := i == len(segments)-1
		switch {
		case doubleDot(segment):
			if len(kept) > 0 {
				kept = kept[:len(kept)-1]
			}
			if last {
				kept = append(kept, "")
			}
		case singleDot(segment):
			if last {
				kept = append(kept, "")
			}
		default:
			kept = append(kept, segment)
		}
	}
	return "/" + strings.Join(kept, "/")
}

func singleDot(segment string) bool {
	return segment == "." || strings.EqualFold(segment, "%2e")
}

func doubleDot(segment string) bool {
	switch strings.ToLower(segment) {
	case "..", ".%2e", "%2e.", "%2e%2e":
		return true
	}
	return false
}

func nodeAPIPath(pathname string) (string, bool) {
	rest, ok := strings.CutPrefix(pathname, "/api/")
	if !ok {
		return "", false
	}
	return strings.TrimSuffix(rest, "/"), true
}
