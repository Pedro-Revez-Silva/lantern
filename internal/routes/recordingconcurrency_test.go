package routes

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/store/storetest"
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
					inner.Go(func() { registry.sweep(t.Context()) })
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
	registry.sweep(t.Context())
}

func registryServer(t *testing.T, f *fixture, registry *viewerRegistry) func(method, path, body string) (int, string) {
	t.Helper()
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
	return func(method, path, body string) (int, string) {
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
}

func TestALegacyReadWhoseClaimLandsAfterTheStrictCutoverIsRefused(t *testing.T) {
	f := recordingFixture(t)
	registry := newViewerRegistry()
	send := registryServer(t, f, registry)
	holder, err := f.raw.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer holder.Close()
	storetest.ExecConn(t, holder, "BEGIN IMMEDIATE")
	done := make(chan reply, 1)
	go func() {
		status, body := send(http.MethodGet, "/api/recordings/"+writeRecording+"/master.m3u8", "")
		done <- reply{status, body}
	}()
	deadline := time.Now().Add(10 * time.Second)
	for !writeSlotTaken(f) {
		if time.Now().After(deadline) {
			storetest.ExecConn(t, holder, "ROLLBACK")
			t.Fatal("the legacy read never reached its claim")
		}
		time.Sleep(time.Millisecond)
	}
	registry.goStrict()
	storetest.ExecConn(t, holder, "COMMIT")
	got := <-done
	expect(t, got.status, got.body, 409, `{"error":"`+messageViewerStrict+`"}`)
	registry.mu.Lock()
	owners := len(registry.legacyOwners)
	registry.mu.Unlock()
	if owners != 0 {
		t.Fatalf("%d legacy owners outlived the cutover", owners)
	}
	if n := count(t, f, "SELECT COUNT(*) FROM media_claim_resources WHERE target_id='archive:recordings'"); n != 0 {
		t.Fatalf("%d archive claims outlived the cutover", n)
	}
}
