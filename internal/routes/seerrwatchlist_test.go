package routes

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
)

func TestSeerrWatchlistKeepsNativeChoicesAndWithdrawsVerifiedRemovals(t *testing.T) {
	const instance = "01234567-abcd-efab-cdef-012345678900"
	key := randomID()
	var initial atomic.Bool
	initial.Store(true)
	var reads atomic.Int32
	source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Api-Key") != key {
			t.Error("Seerr API key did not match test configuration")
			w.WriteHeader(401)
			return
		}
		switch r.URL.Path {
		case "/api/v1/settings/public":
			fmt.Fprintf(w, `{"plexClientIdentifier":%q,"applicationTitle":"Household Seerr"}`, instance)
		case "/api/v1/user/1/watchlist":
			reads.Add(1)
			if initial.Load() {
				fmt.Fprint(w, `{"page":1,"totalPages":1,"totalResults":3,"results":[{"tmdbId":50,"mediaType":"movie","createdAt":0},{"tmdbId":51,"mediaType":"movie","createdAt":0},{"tmdbId":52,"mediaType":"movie","createdAt":0}]}`)
			} else {
				fmt.Fprint(w, `{"page":1,"totalPages":1,"totalResults":1,"results":[{"tmdbId":52,"mediaType":"movie","createdAt":0}]}`)
			}
		default:
			t.Errorf("unexpected source path %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(source.Close)
	env := nodeenv.Options{Standalone: true, SeerrImport: nodeenv.SeerrImport{URL: source.URL, Instance: instance, APIKey: key}}
	f := newFixtureWith(t, env)
	storetest.Exec(t, f.raw, "UPDATE accounts SET age_limit=NULL WHERE id='home'")
	storetest.Exec(t, f.raw, `CREATE TABLE external_identities (
		source TEXT, server_id TEXT, kind TEXT, external_id TEXT, native_id TEXT, created_at INTEGER,
		PRIMARY KEY(source,server_id,kind,external_id))`)
	storetest.Exec(t, f.raw, "INSERT INTO external_identities (source,server_id,kind,external_id,native_id) VALUES ('seerr',?,'user','1','owner')", instance)
	storetest.Exec(t, f.raw, `INSERT INTO titles (id,name,kind,external_ids)
		VALUES ('ordinary','Ordinary','movie','{"tmdb":50}'),('local-choice','Local choice','movie','{"tmdb":51}'),
		('still-listed','Still listed','movie','{"tmdb":52}')`)
	h := newSeerrRoutes(newArrRoutes(env))
	kernel := api.NewKernel(api.Options{Store: f.store, Standalone: true, Clock: func() time.Time { return time.UnixMilli(now) }})
	t.Cleanup(kernel.Close)
	router, disabled, err := api.NewRouter(t.Context(), kernel, h.watchRoutes(), api.Selection{Groups: []string{SeerrGroup}})
	if err != nil || len(disabled) != 0 {
		t.Fatal(err, disabled)
	}
	send := func(method, path, body string, status int) map[string]any {
		t.Helper()
		request := httptest.NewRequest(method, "/api/"+path, strings.NewReader(body))
		request.Header.Set("Cookie", "lantern_device="+ownerToken)
		request.Header.Set("X-Lantern-Request", "1")
		recorder := httptest.NewRecorder()
		handler, ok := router.Claim(request)
		if !ok {
			t.Fatalf("no native handler for %s %s", method, path)
		}
		handler.ServeHTTP(recorder, request)
		text := recorder.Body.Bytes()
		if recorder.Code != status || recorder.Header().Get("Cache-Control") != "private, no-store" {
			t.Fatalf("%s %s returned %d %s", method, path, recorder.Code, text)
		}
		var response map[string]any
		if err := json.Unmarshal(text, &response); err != nil {
			t.Fatal(err)
		}
		return response
	}
	move := func() map[string]any {
		started := send("POST", seerrWatchPath, "{}", 201)
		url := seerrWatchPath + "/" + started["id"].(string)
		step := func(n int) map[string]any {
			return send("POST", url+"/steps", fmt.Sprintf(`{"step":%d}`, n), 200)["move"].(map[string]any)
		}
		var next = 1
		state := started
		for state["state"] == "reading" {
			state = step(next)
			next++
		}
		confirmation := fmt.Sprintf(`{"digest":%q,"acknowledge":true}`, state["digest"])
		send("POST", url+"/confirm", confirmation, 200)
		if dup := send("POST", url+"/confirm", confirmation, 200); dup["duplicate"] != true {
			t.Fatal(dup)
		}
		step(next)
		return step(next + 1)
	}
	if result := move(); result["counts"].(map[string]any)["added"] != float64(3) || reads.Load() != 1 {
		t.Fatalf("initial move: %v, reads %d", result, reads.Load())
	}
	status, body := f.send("POST", "/api/titles/local-choice/watch-later", ownerToken, `{"saved":true}`)
	expect(t, status, body, 200, `{"saved":true}`)
	initial.Store(false)
	if result := move(); result["counts"].(map[string]any)["withdrawn"] != float64(1) || reads.Load() != 3 {
		t.Fatalf("follow-up move: %v, reads %d", result, reads.Load())
	}
	rows, err := f.raw.Query("SELECT title_id,state FROM seerr_watch_later_ownership ORDER BY title_id")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for _, want := range [][2]string{{"local-choice", "released"}, {"ordinary", "withdrawn"}, {"still-listed", "owned"}} {
		var title, state string
		if !rows.Next() || rows.Scan(&title, &state) != nil || title != want[0] || state != want[1] {
			t.Fatalf("ownership %q %q, want %v", title, state, want)
		}
	}
}
