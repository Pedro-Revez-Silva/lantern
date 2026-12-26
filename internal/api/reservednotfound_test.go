package api

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestReservedNotFoundDeclaresALengthOnlyWhenItSendsTheBody(t *testing.T) {
	const payload = `{"error":"Not found."}`
	for method, want := range map[string][2]string{
		http.MethodGet:  {"22", payload},
		http.MethodPost: {"22", payload},
		http.MethodHead: {"", ""},
	} {
		recorder := httptest.NewRecorder()
		ReservedNotFound(recorder, httptest.NewRequest(method, "http://lantern.test/api/apple-app/release", nil))
		if recorder.Code != http.StatusNotFound || recorder.Header().Get("Content-Length") != want[0] || recorder.Body.String() != want[1] ||
			recorder.Header().Get("Cache-Control") != "no-store" || recorder.Header().Get("Referrer-Policy") != "no-referrer" ||
			recorder.Header().Get("X-Content-Type-Options") != "nosniff" || recorder.Header().Get("Content-Type") != "application/json" {
			t.Errorf("%s: %d %v %q", method, recorder.Code, recorder.Header(), recorder.Body)
		}
	}
}
