package routes

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"lantern/internal/api"
)

func TestTheViewerRegistrySurvivesConcurrentStartsHeartbeatsStopsSweepsAndReads(t *testing.T) {
	f := recordingFixture(t)
	registry := newViewerRegistry()
	routes := recordingRoutes{env: newRecordingEnv(f.env), viewers: registry}
	router, _, err := api.NewRouter(t.Context(), f.kernel, routes.routes(routes.env), api.Selection{All: true})
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if handler, ok := router.Claim(r); ok {
			handler.ServeHTTP(w, r)
			return
		}
		w.WriteHeader(http.StatusTeapot)
	}))
	t.Cleanup(server.Close)
	send := func(method, path, body string) (int, string) {
		request, _ := http.NewRequest(method, server.URL+path, strings.NewReader(body))
		request.Header.Set("Cookie", "lantern_device="+ownerToken)
		request.Header.Set("X-Lantern-Request", "1")
		response, err := http.DefaultTransport.RoundTrip(request)
		if err != nil {
			return 0, err.Error()
		}
		defer response.Body.Close()
		payload, _ := io.ReadAll(response.Body)
		return response.StatusCode, string(payload)
	}
	base := "/api/recordings/" + writeRecording
	var group sync.WaitGroup
	for worker := range 6 {
		group.Go(func() {
			for range 4 {
				status, body := send(http.MethodPost, base+"/viewer", "{}")
				if status != http.StatusCreated {
					continue
				}
				var viewer viewerDTO
				if json.Unmarshal([]byte(body), &viewer) != nil {
					t.Error(body)
					return
				}
				var inner sync.WaitGroup
				for range 4 {
					inner.Go(func() { send(http.MethodPost, base+"/viewer/"+viewer.ID+"/heartbeat", "{}") })
					inner.Go(func() { send(http.MethodGet, base+"/master.m3u8?viewer="+viewer.ID, "") })
					inner.Go(func() { send(http.MethodGet, base+"/asset/"+writeAsset+"?viewer="+viewer.ID, "") })
					inner.Go(registry.sweep)
				}
				if worker%2 == 0 {
					inner.Go(func() { send(http.MethodDelete, base+"/viewer/"+viewer.ID, "{}") })
				}
				inner.Go(func() { send(http.MethodGet, base+"/master.m3u8", "") })
				inner.Wait()
			}
		})
	}
	group.Wait()
	registry.goStrict()
	registry.sweep()
}
