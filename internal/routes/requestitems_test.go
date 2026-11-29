package routes

import (
	"net/http"
	"strings"
	"testing"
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
