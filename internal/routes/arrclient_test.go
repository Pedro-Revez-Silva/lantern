package routes

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestArrTransportClassifiesResponses(t *testing.T) {
	key := newID()
	dir := t.TempDir()
	keyFile := filepath.Join(dir, "key")
	if err := os.WriteFile(keyFile, []byte(key+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Api-Key") != key || r.Header.Get("Accept") != "application/json" {
			t.Error("missing Arr authorization or accept header")
		}
		switch r.URL.Path {
		case "/arr/api/v3/system/status":
			fmt.Fprint(w, `{"appName":"Radarr","version":"6.4.0"}`)
		case "/arr/api/v3/unauthorized":
			w.WriteHeader(401)
		case "/arr/api/v3/malformed":
			fmt.Fprint(w, `{"appName":"Radarr","version":6}`)
		case "/arr/api/v3/large":
			fmt.Fprint(w, strings.Repeat("x", arrResponseLimit+1))
		case "/arr/api/v3/redirect":
			http.Redirect(w, r, "/followed", 302)
		case "/arr/api/v3/timeout":
			<-r.Context().Done()
		case "/arr/api/v3/movie", "/arr/api/v3/series":
			if r.Method != http.MethodPost || r.Header.Get("Content-Type") != "application/json" {
				t.Error("wrong Arr mutation method or content type")
			}
			w.WriteHeader(400)
			fmt.Fprint(w, `[{"propertyName":"TmdbId","errorMessage":"Movie has already been added"}]`)
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
			w.WriteHeader(500)
		}
	}))
	defer server.Close()
	targetBase, _, ok := arrBaseAddress(server.URL + "/arr")
	if !ok {
		t.Fatal("invalid fixture URL")
	}
	target := arrTarget{app: "radarr", keyFile: keyFile, base: targetBase}
	client := arrHTTP{acquisitionHTTPClient()}
	defer client.client.CloseIdleConnections()
	client.client.Timeout = 500 * time.Millisecond
	for _, test := range []struct{ path, message string }{
		{"system/status", ""},
		{"unauthorized", "Radarr could not answer this read. Try again shortly."},
		{"malformed", "Radarr returned an unexpected answer."},
		{"large", "The acquisition service response is too large."},
		{"redirect", "Radarr could not answer this read. Try again shortly."},
		{"timeout", "Radarr could not be reached. Nothing was changed."},
	} {
		t.Run(test.path, func(t *testing.T) {
			value, err := client.read(t.Context(), target, test.path, arrSystemStatus)
			if test.message == "" {
				if err != nil || arrText(value, "version") != "6.4.0" {
					t.Fatalf("unexpected status: %v", err)
				}
			} else if sourceMessage(err, "") != test.message {
				t.Fatalf("got %v, want %q", err, test.message)
			}
		})
	}
	for _, test := range []struct{ path, property, expected string }{
		{"movie", "TmdbId", "exists"}, {"movie", "OtherId", "rejected"}, {"series", "", "exists"},
	} {
		out := client.write(t.Context(), target, key, test.path, http.MethodPost, []int{1}, arrWriteCheck{
			status: 201, schema: arrMovie, acceptDuplicate: true, duplicateProperty: test.property,
		})
		if out.kind != test.expected {
			t.Fatalf("got %q, want %q for %s", out.kind, test.expected, test.path)
		}
	}
	server.Close()
	refused := arrHTTP{acquisitionHTTPClient()}
	defer refused.client.CloseIdleConnections()
	if out := refused.write(t.Context(), target, key, "movie", http.MethodPost, []int{1}, arrWriteCheck{status: 201}); out.kind != "not-sent" {
		t.Fatalf("connection refusal classified as %q", out.kind)
	}
}

func TestArrTargetConfiguration(t *testing.T) {
	targets, problems := arrTargetConfiguration(`[
		{"id":"movies","app":"radarr","url":"HTTP://127.1:080/arr//","apiKeyFile":"/example/arr","seerrAddresses":["http://localhost:80/arr","http://LOCALHOST/arr/"]},
		{"id":"movies","app":"radarr","url":"http://localhost","apiKeyFile":"/example/arr"},
		{"id":"series","app":"sonarr","url":"http://localhost/?secret","apiKeyFile":"/example/arr"},
		{"id":"no-key","app":"sonarr","url":"http://localhost","apiKeyFile":"relative"}
	]`)
	if len(targets) != 1 || len(problems) != 3 {
		t.Fatalf("got %d targets and %d problems", len(targets), len(problems))
	}
	target := targets[0]
	if target.base.String() != "http://127.0.0.1/arr//" || len(target.aliases) != 1 ||
		target.aliases[0].key() != "http://localhost:80/arr" {
		t.Fatalf("unexpected target address or aliases")
	}
	if _, err := configuredArrTarget(targets, problems, target.id); sourceMessage(err, "") != "Target ids must be unique." {
		t.Fatalf("duplicate target remained usable: %v", err)
	}
}
