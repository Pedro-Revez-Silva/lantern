package frontdoor

import (
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestHealthReportsAHealthyUpstream(t *testing.T) {
	upstream := &recordingUpstream{respond: func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}}
	front, _ := frontFor(t, upstream)
	response, body := send(t, mustRequest(t, http.MethodGet, front.URL+HealthPath, nil))
	if response.StatusCode != http.StatusOK || string(body) != `{"ok":true,"lanternd":"running","upstream":{"ok":true,"status":200}}` {
		t.Fatalf("got %d %s", response.StatusCode, body)
	}
	if seen := upstream.last(t); upstream.count() != 1 || seen.uri != "/api/health" {
		t.Fatalf("upstream saw %d requests, last %q; the health path itself must not be proxied", upstream.count(), seen.uri)
	}
}

func TestHealthReportsAnUnhealthyUpstream(t *testing.T) {
	failing := &recordingUpstream{respond: func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}}
	front, _ := frontFor(t, failing)
	response, body := send(t, mustRequest(t, http.MethodGet, front.URL+HealthPath, nil))
	if response.StatusCode != http.StatusServiceUnavailable || string(body) != `{"ok":false,"lanternd":"running","upstream":{"ok":false,"status":500,"error":"unhealthy answer"}}` {
		t.Fatalf("got %d %s", response.StatusCode, body)
	}
}

func TestHealthReportsAnUnreachableUpstream(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := listener.Addr().String()
	listener.Close()
	front := httptest.NewServer(New(Options{Config: testConfig(t, "http://"+address), Logger: quietLogger()}))
	defer front.Close()
	response, body := send(t, mustRequest(t, http.MethodGet, front.URL+HealthPath, nil))
	if response.StatusCode != http.StatusServiceUnavailable || string(body) != `{"ok":false,"lanternd":"running","upstream":{"ok":false,"error":"unreachable"}}` {
		t.Fatalf("got %d %s", response.StatusCode, body)
	}
	post, body := send(t, mustRequest(t, http.MethodPost, front.URL+HealthPath, nil))
	expectErrorBody(t, post, body, http.StatusMethodNotAllowed, "Use GET for the health check.")
}
