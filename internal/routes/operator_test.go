package routes

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/backgroundjobs"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
)

func TestOperatorRoutesReadAndReviewDurably(t *testing.T) {
	env := nodeenv.Options{BackgroundWorkOwner: "lanternd", Standalone: true, AcquisitionReady: true}
	f := newFixtureWith(t, env)
	c := backgroundControl{worker: backgroundjobs.New(f.kernel, nil, map[string]backgroundjobs.Handler{
		"library": {Run: func(context.Context, *backgroundjobs.Attempt) (backgroundjobs.Outcome, error) {
			return backgroundjobs.Outcome{}, nil
		}},
	})}
	wakes := 0
	c.worker.Timers = map[string]backgroundjobs.Timer{"job-event-retention": {Wake: func() { wakes++ }}}
	routes := append(c.routes(env), c.overviewRoutes(env)...)
	routes = append(routes, jobEventExportRoutes()...)
	groups := []string{BackgroundWorkGroup, OperatorStatusGroup, JobEventExportGroup}
	router, disabled, err := api.NewRouter(t.Context(), f.kernel, routes, api.Selection{Groups: groups})
	if err != nil || len(disabled) != 0 {
		t.Fatal(err, disabled)
	}
	entry := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if handler, ok := router.Claim(r); ok {
			handler.ServeHTTP(w, r)
		} else {
			w.WriteHeader(418)
		}
	})
	storetest.Exec(t, f.raw, `INSERT INTO background_jobs (id,kind,target,state,updated_at,message)
		VALUES ('11111111111111111111111111111111','library','default','completed',123,'redacted')`)
	storetest.Exec(t, f.raw, `INSERT INTO background_events (id,job_id,kind,message,at)
		VALUES ('22222222222222222222222222222222','11111111111111111111111111111111','completed','redacted',123)`)
	storetest.Exec(t, f.raw, `INSERT INTO settings VALUES ('last_scan','2026-11-30 11:00:00')`)
	send := func(method, path, token, body string, want int) string {
		t.Helper()
		res := recorderVOD(entry, method, "/api/"+path, token, body)
		if res.Code != want {
			t.Fatalf("%s %s: %d %s", method, path, res.Code, res.Body.String())
		}
		return res.Body.String()
	}
	initialStatus := send("GET", "manage/status", ownerToken, "", 200)
	if strings.Contains(initialStatus, `"backgroundWarnings":`) {
		t.Fatal(initialStatus)
	}
	for _, want := range []string{`"healthy":true`, `"jobs":[{"state":"completed","count":1}]`,
		`"lastLibraryScan":"2026-11-30 11:00:00"`, `"acquisition":false`} {
		if !strings.Contains(initialStatus, want) {
			t.Fatal(initialStatus)
		}
	}
	send("GET", "manage/status", memberToken, "", 403)
	download := send("GET", "manage/job-event-export?kind=library", ownerToken, "", 200)
	if strings.Contains(download, "redacted") || !strings.Contains(download, `"at":"1970-01-01T00:00:00.123Z"`) {
		t.Fatal(download)
	}
	send("GET", "manage/job-event-export?kind=library&kind=library", ownerToken, "", 400)
	send("GET", "manage/job-event-export?kind=upgrade", ownerToken, "", 400)
	send("GET", "manage/job-event-export", memberToken, "", 403)
	storetest.Exec(t, f.raw, "UPDATE background_events SET kind='private' WHERE id='22222222222222222222222222222222'")
	if body := send("GET", "manage/job-event-export", ownerToken, "", 500); !strings.Contains(body, exportUnreadable) {
		t.Fatal(body)
	}
	send("GET", "manage/automation", ownerToken, "", 200)
	send("POST", "manage/automation", ownerToken, `{"acquisition":true,"library":false,"iptv":false,"searchMinutes":30,"libraryMinutes":60,"iptvMinutes":360}`, 503)
	send("POST", "manage/automation", ownerToken, `{"acquisition":false,"library":true,"iptv":false,"searchMinutes":30,"libraryMinutes":60,"iptvMinutes":360}`, 200)
	storetest.Exec(t, f.raw, "INSERT INTO background_jobs (id,kind,target,state) VALUES ('old','upgrade','title','failed')")
	send("POST", "manage/jobs/old", ownerToken, "", 503)
	storetest.Exec(t, f.raw, "INSERT INTO background_jobs (id,kind,target,state) VALUES ('parked','acquire','private target','review')")
	storetest.Exec(t, f.raw, "UPDATE settings SET value=json_set(value,'$.acquisition',json('true')) WHERE key='automation'")
	status := send("GET", "manage/status", ownerToken, "", 200)
	var paused struct{ BackgroundWarnings []string }
	if err := json.Unmarshal([]byte(status), &paused); err != nil {
		t.Fatal(err)
	}
	warnings := strings.Join(paused.BackgroundWarnings, " ")
	if !strings.Contains(warnings, "settings.automation.acquisition") ||
		!strings.Contains(warnings, `1 "acquire" ("review")`) || strings.Contains(status, "private target") {
		t.Fatal(status)
	}
	send("POST", "manage/jobs/parked", ownerToken, "", 503)
	var stateAfterRetry string
	if err := f.raw.QueryRow("SELECT state FROM background_jobs WHERE id='parked'").Scan(&stateAfterRetry); err != nil || stateAfterRetry != "review" {
		t.Fatal(stateAfterRetry, err)
	}

	send("GET", jobRetentionPath, memberToken, "", 403)
	send("POST", jobRetentionPath+"/previews", ownerToken, `{"retentionDays":7,"keepPerJob":10,"expectedRevision":1}`, 409)
	var preview retentionPreview
	body := send("POST", jobRetentionPath+"/previews", ownerToken, `{"retentionDays":7,"keepPerJob":10,"expectedRevision":0}`, 201)
	if err := json.Unmarshal([]byte(body), &preview); err != nil || preview.Counts.ProtectedLatest != 1 {
		t.Fatal(body, err)
	}
	confirmPath := jobRetentionPath + "/previews/" + preview.ID + "/confirm"
	confirmation := `{"digest":"` + preview.Digest + `","acknowledge":true}`
	if body := send("POST", confirmPath, ownerToken, confirmation, 200); !strings.Contains(body, `"replayed":false`) {
		t.Fatal(body)
	}
	if body := send("POST", confirmPath, ownerToken, confirmation, 200); !strings.Contains(body, `"replayed":true`) || wakes != 1 {
		t.Fatal(body, wakes)
	}
	if body := send("POST", jobRetentionPath+"/disable", ownerToken, "{}", 200); !strings.Contains(body, `"state":"off"`) {
		t.Fatal(body)
	}
	var state string
	if err := f.raw.QueryRow("SELECT state FROM job_event_retention WHERE id=1").Scan(&state); err != nil || state != "off" {
		t.Fatal(state, err)
	}
}

func TestRequestRetryUsesTheDemoPreviewTransaction(t *testing.T) {
	f := newFixture(t)
	seedTVGuide(t, f,
		"INSERT INTO accounts (id,username,name,password) VALUES ('demo-household','demo','Demo','')",
		"INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES ('demo-owner','demo-household','Demo owner','amber',1)",
		"INSERT INTO titles (id,name,kind,age_rating,sample) VALUES ('film','Film','movie',10,1)",
		"INSERT INTO interests (id,profile_id,title_id) VALUES ('interest','demo-owner','film')",
		"INSERT INTO acquisition_previews (title_id,status) VALUES ('film','failed')",
	)
	storetest.Exec(t, f.raw, "UPDATE devices SET active_profile_id='demo-owner' WHERE token=?", api.Digest(ownerToken))
	storetest.Exec(t, f.raw, "INSERT INTO device_accounts VALUES (?,'demo-household')", api.Digest(ownerToken))
	storetest.Exec(t, f.raw, "UPDATE account_sessions SET account_id='demo-household' WHERE id='session-owner'")
	k := api.NewKernel(api.Options{Store: f.store, Demo: true, Clock: func() time.Time { return time.UnixMilli(now) }})
	defer k.Close()
	router, _, err := api.NewRouter(t.Context(), k, requestItemsRoutes(f.env, nil), api.Selection{Groups: []string{requestReviewGroup}})
	if err != nil {
		t.Fatal(err)
	}
	entry := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if handler, ok := router.Claim(r); ok {
			handler.ServeHTTP(w, r)
		} else {
			w.WriteHeader(418)
		}
	})
	retry := func() *httptest.ResponseRecorder {
		return recorderVOD(entry, "POST", "/api/requests/film/retry", ownerToken, "")
	}
	resp := retry()
	if resp.Code != 200 || !strings.Contains(resp.Body.String(), `"status":"requested"`) {
		t.Fatal(resp.Code, resp.Body.String())
	}
	resp = retry()
	expect(t, resp.Code, resp.Body.String(), 409, `{"error":"This request does not need a retry."}`)
	var events int
	if err := f.raw.QueryRow("SELECT COUNT(*) FROM request_events WHERE kind='retry' AND simulated=1").Scan(&events); err != nil || events != 1 {
		t.Fatal(events, err)
	}
}
