package routes

import (
	"net/http"
	"strings"
	"testing"

	"lantern/internal/nodeenv"
)

func TestRequestSubmissionAndWithdrawalArePersonalAndDurable(t *testing.T) {
	f := newFixture(t)
	seedTVGuide(t, f,
		"UPDATE profiles SET can_request=1 WHERE id='member'",
		"INSERT INTO titles (id,name,kind,age_rating) VALUES ('show','Show','series',10),('adult','Adult','movie',15)",
		"INSERT INTO title_seasons (title_id,number,name,episode_count) VALUES ('show',1,'One',3),('show',2,'Two',2)",
		"INSERT INTO request_policies VALUES ('home',1)",
	)
	status, body := f.send(http.MethodPost, "/api/requests/show", memberToken, `{"seasons":[2,1,2]}`)
	if status != 201 || !strings.Contains(body, `"seasons":[1,2]`) || !strings.Contains(body, `"status":"pending-approval"`) {
		t.Fatalf("submission %d %s", status, body)
	}
	status, body = f.send(http.MethodPost, "/api/requests/show", memberToken, `{"seasons":[1,2]}`)
	if status != 201 {
		t.Fatalf("repeat submission %d %s", status, body)
	}
	status, body = f.send(http.MethodDelete, "/api/requests/show", ownerToken, "")
	expect(t, status, body, 404, `{"error":"This profile has not requested this title."}`)
	status, body = f.send(http.MethodGet, "/api/manage/requests", ownerToken, "")
	if status != 200 || !strings.Contains(body, `"requestedBy":{"name":"Member","accountName":"Home"}`) {
		t.Fatalf("managed requests %d %s", status, body)
	}
	status, body = f.send(http.MethodGet, "/api/requests/adult/context", memberToken, "")
	expect(t, status, body, 404, `{"error":"This title is not available for this profile."}`)
	for i := 0; i < 2; i++ {
		status, body = f.send(http.MethodDelete, "/api/requests/show", memberToken, "")
		if status != 200 || !strings.Contains(body, `"status":"withdrawn"`) {
			t.Fatalf("withdrawal %d %s", status, body)
		}
	}
	status, body = f.send(http.MethodGet, "/api/requests", memberToken, "")
	expect(t, status, body, 200, "[]")
	status, body = f.send(http.MethodGet, "/api/requests?history=true", memberToken, "")
	if status != 200 || !strings.Contains(body, `"withdrawn"`) {
		t.Fatalf("history %d %s", status, body)
	}
	var events, acquisitions string
	if err := f.raw.QueryRow("SELECT group_concat(kind,',') FROM (SELECT kind FROM request_events ORDER BY rowid)").Scan(&events); err != nil {
		t.Fatal(err)
	}
	if err := f.raw.QueryRow("SELECT status FROM acquisitions WHERE title_id='show'").Scan(&acquisitions); err != nil {
		t.Fatal(err)
	}
	if events != "requested,pending-approval,withdrawn" || acquisitions != "requested" {
		t.Fatalf("events %q, acquisition %q", events, acquisitions)
	}
}

func TestRequestSubmissionHandsBackAnUnprovenNewRequestBeforeChangingRows(t *testing.T) {
	f := newFixture(t)
	seedTVGuide(t, f,
		"INSERT INTO titles (id,name,kind,age_rating) VALUES ('film','Film','movie',10)",
		"INSERT INTO download_jobs (id,title_id,info_hash,release_title,indexer_id,indexer_name,policy,scope,state,selected_by) VALUES ('job','film','hash','Release',1,'Fixture','{}','{}','queued','owner')",
	)
	status, body := f.send(http.MethodPost, "/api/requests/film", ownerToken, "{}")
	expect(t, status, body, http.StatusTeapot, "")
	var rows int
	if err := f.raw.QueryRow("SELECT (SELECT COUNT(*) FROM interests)+(SELECT COUNT(*) FROM acquisitions)+(SELECT COUNT(*) FROM request_events)").Scan(&rows); err != nil || rows != 0 {
		t.Fatalf("request rows %d, %v", rows, err)
	}
}

func TestStandaloneRequestDemoUsesTheDisabledPreviewContract(t *testing.T) {
	f := newFixtureWith(t, nodeenv.Options{Standalone: true})
	seedTVGuide(t, f, "INSERT INTO titles (id,name,kind,age_rating) VALUES ('film','Film','movie',10),('other','Other','movie',10)")
	status, body := f.send(http.MethodPost, "/api/requests/film", ownerToken, "{}")
	if status != http.StatusCreated {
		t.Fatalf("submit: %d %s", status, body)
	}
	for _, tc := range []struct {
		path, token, input, body string
		status                   int
	}{
		{"film/demo", "", `{"status":"failed"}`, `{"error":"Sign in to continue."}`, 401},
		{"film/demo", ownerToken, `{"status":"failed","progress":100}`, `{"error":"Check the fields and try again."}`, 400},
		{"other/demo", ownerToken, `{"status":"failed"}`, `{"error":"This profile has not requested this title."}`, 404},
		{"film/demo", ownerToken, `{"status":"failed"}`, `{"error":"Acquisition previews are only available to the demo household owner."}`, 403},
		{"film/demo/extra", ownerToken, `{"status":"downloading","progress":null}`, `{"error":"Acquisition previews are only available to the demo household owner."}`, 403},
	} {
		t.Run(tc.path+"/"+tc.input, func(t *testing.T) {
			status, body := f.send(http.MethodPatch, "/api/requests/"+tc.path, tc.token, tc.input)
			expect(t, status, body, tc.status, tc.body)
		})
	}
}

func TestStandaloneReviewReleasesEligibleSeerrHolds(t *testing.T) {
	f := newFixtureWith(t, nodeenv.Options{Standalone: true})
	seedTVGuide(t, f,
		"CREATE TABLE seerr_request_imports (interest_id TEXT, instance_id TEXT, source_request_id TEXT, migration_id TEXT, source_updated_at TEXT, fingerprint TEXT, route TEXT, route_state TEXT, route_version INTEGER, route_digest TEXT)",
		"UPDATE profiles SET can_request=1 WHERE id='member'",
		"INSERT INTO titles (id,name,kind,age_rating) VALUES ('film','Film','movie',10),('other','Other','movie',10),('third','Third','movie',10)",
		"INSERT INTO interests (id,profile_id,title_id,requested_at) VALUES ('current','member','film','2020-01-01'),('superseded','member','other','2020-01-02'),('without-decision','member','third','2020-01-01')",
		"INSERT INTO request_decisions (interest_id,state) VALUES ('current','pending'),('superseded','pending')",
		`INSERT INTO request_import_holds (interest_id,source,instance_id,migration_id,requested_at,decision_state,decision_seasons,decision_updated_at,quality,source_statuses,created_at)
		  SELECT id,'seerr','old-instance','old-move','2020-01-01','pending','null','2020-01-01','standard','[]',1 FROM interests`,
	)
	for _, tc := range []struct {
		id, body, state string
		status          int
	}{
		{"superseded", `{"ok":true}`, "approved", 200},
		{"current", `{"ok":true}`, "approved", 200},
		{"without-decision", `{"ok":true}`, "approved", 200},
	} {
		t.Run(tc.id, func(t *testing.T) {
			status, body := f.send(http.MethodPost, "/api/manage/review/"+tc.id, ownerToken, `{"state":"approved"}`)
			expect(t, status, body, tc.status, tc.body)
			var state string
			if err := f.raw.QueryRow("SELECT state FROM request_decisions WHERE interest_id=?", tc.id).Scan(&state); err != nil || state != tc.state {
				t.Fatalf("stored decision %q, %v", state, err)
			}
			if tc.id == "current" {
				scanAssertCount(t, f, "SELECT COUNT(*) FROM request_import_holds WHERE interest_id='current' AND allowed_at IS NOT NULL", 1)
			}
		})
	}
}

func TestStandaloneRequestSubmissionDoesNotScheduleAcquisition(t *testing.T) {
	f := newFixtureWith(t, nodeenv.Options{Standalone: true, BackgroundWorkOwner: "lanternd"})
	seedTVGuide(t, f, "INSERT INTO titles (id,name,kind,age_rating) VALUES ('film','Film','movie',10)")
	status, body := f.send(http.MethodPost, "/api/requests/film", ownerToken, "{}")
	if status != http.StatusCreated || !strings.Contains(body, `"status":"requested"`) || !strings.Contains(body, `"availability":"unavailable"`) {
		t.Fatalf("submission: %d %s", status, body)
	}
	var jobs int
	if err := f.raw.QueryRow("SELECT COUNT(*) FROM background_jobs").Scan(&jobs); err != nil || jobs != 0 {
		t.Fatal(jobs, err)
	}
}
