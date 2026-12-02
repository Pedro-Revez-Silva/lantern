package routes

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"testing"

	"lantern/internal/api"
	"lantern/internal/nodeenv"
)

func TestDelugeDropsTheSecondExpiredSession(t *testing.T) {
	var mu sync.Mutex
	var methods []string
	generation := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var call struct {
			Method string
			ID     int
		}
		if err := json.NewDecoder(r.Body).Decode(&call); err != nil {
			t.Error(err)
			return
		}
		mu.Lock()
		defer mu.Unlock()
		methods = append(methods, call.Method)
		answer := map[string]any{"id": call.ID, "result": true, "error": nil}
		if call.Method == "auth.login" {
			generation++
			w.Header().Set("Set-Cookie", "_session_id="+strings.Repeat("a", 64)+strconv.Itoa(generation)+"; Path=/")
		} else if generation <= 2 {
			answer["result"] = nil
			answer["error"] = map[string]int{"code": 1}
		}
		w.Header().Set("Content-Type", "application/json")
		if err := json.NewEncoder(w).Encode(answer); err != nil {
			t.Error(err)
		}
	}))
	defer server.Close()
	d := newCompletedDownloader(nodeenv.CompletedDownloader{DelugePassword: "fixture"})
	defer d.client.CloseIdleConnections()
	target := downloadEndpoint{address: server.URL}
	var failure *api.Error
	if _, err := d.delugeCall(t.Context(), target, "web.connected", []any{}, 4096); !errors.As(err, &failure) || failure.Status != 502 || failure.Message != downloadDelugeSignIn {
		t.Fatalf("first read: got %v, want the sign-in error", err)
	}
	answer, err := d.delugeCall(t.Context(), target, "web.connected", []any{}, 4096)
	if err != nil || answer.result != true {
		t.Fatalf("second read: got %v, %v", answer.result, err)
	}
	want := []string{"auth.login", "web.connected", "auth.login", "web.connected", "auth.login", "web.connected"}
	mu.Lock()
	defer mu.Unlock()
	if !reflect.DeepEqual(methods, want) {
		t.Fatalf("provider calls = %v, want %v", methods, want)
	}
}
