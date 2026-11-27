package routes

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func concretePath(pattern []string, injected int, value string) string {
	parts := make([]string, len(pattern))
	for i, segment := range pattern {
		switch {
		case i == injected:
			parts[i] = value
		case segment == "*" || strings.HasPrefix(segment, "..."):
			parts[i] = "a/b"
		case strings.HasPrefix(segment, ":"):
			parts[i] = "x1"
		default:
			parts[i] = segment
		}
	}
	return "/api/" + strings.Join(parts, "/")
}

func TestPathsNodeCannotDecodeAreHandedToNodeOnEveryNativeRoute(t *testing.T) {
	f := newFixture(t)
	undecodable := []string{"%FF", "%C0%AF", "x%FF", "%ED%A0%80", "%E2%82", "a/%FF"}
	checked := 0
	for _, route := range All(f.env) {
		if route.Withheld != "" {
			continue
		}
		pattern := strings.Split(route.Path, "/")
		for i, segment := range pattern {
			variable := strings.HasPrefix(segment, ":") || strings.HasPrefix(segment, "...") || segment == "*"
			if !variable {
				continue
			}
			clean := httptest.NewRequest(route.Method, concretePath(pattern, -1, ""), nil)
			if _, claimed := f.router.Claim(clean); !claimed {
				continue
			}
			for _, value := range undecodable {
				if value == "a/%FF" && !(strings.HasPrefix(segment, "...") || segment == "*") {
					continue
				}
				path := concretePath(pattern, i, value)
				if _, claimed := f.router.Claim(httptest.NewRequest(route.Method, path, nil)); claimed {
					t.Errorf("%s %s: claimed %s, which Node refuses with 400 before routing", route.Method, route.Path, path)
				}
				checked++
			}
		}
	}
	if checked < 50 {
		t.Fatalf("only %d undecodable paths were checked", checked)
	}
}
