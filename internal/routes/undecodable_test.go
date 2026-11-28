package routes

import (
	"net/http"
	"net/http/httptest"
	"reflect"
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

func TestUnavailableVODSessionsPreserveReservedPathProtocol(t *testing.T) {
	f := newFixture(t)
	base := "/api/playback/" + newSessionID()
	for _, tc := range []struct {
		method, resource string
		status           int
		body             string
	}{
		{http.MethodGet, "/%FF", http.StatusBadRequest, "Invalid URL"},
		{http.MethodHead, "/%FF", http.StatusBadRequest, ""},
		{http.MethodOptions, "/%FF", http.StatusBadRequest, "Invalid URL"},
		{http.MethodOptions, "/original", http.StatusNoContent, ""},
	} {
		t.Run(tc.method+tc.resource, func(t *testing.T) {
			request := httptest.NewRequest(tc.method, base+tc.resource, nil)
			healthy, ok := f.router.Claim(request)
			if !ok {
				t.Fatal("the normal router did not reserve the Go session path")
			}
			fallback, ok := (UnavailableVODSessions{}).Claim(request)
			if !ok {
				t.Fatal("the fallback did not reserve the Go session path")
			}
			expected, actual := httptest.NewRecorder(), httptest.NewRecorder()
			healthy.ServeHTTP(expected, request)
			fallback.ServeHTTP(actual, request)
			if actual.Code != tc.status || actual.Body.String() != tc.body || !reflect.DeepEqual(actual.Header(), expected.Header()) {
				t.Fatalf("fallback returned %d %q %v, want %d %q %v", actual.Code, actual.Body.String(),
					actual.Header(), tc.status, tc.body, expected.Header())
			}
		})
	}
	get := httptest.NewRequest(http.MethodGet, base+"/original", nil)
	handler, claimed := (UnavailableVODSessions{}).Claim(get)
	if !claimed {
		t.Fatal("the fallback forwarded a Go-issued session")
	}
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, get)
	if response.Code != http.StatusServiceUnavailable {
		t.Fatalf("the fallback answered %d for a valid Go request", response.Code)
	}
}
