package routes

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"lantern/internal/api"
	"lantern/internal/store/storetest"
	"lantern/internal/vod"
)

func TestVODVersionProgressCommitsTheItemAndVersionOrdersTogether(t *testing.T) {
	f := newVodFixture(t)
	post := func(path, body string, status int, reply string) {
		t.Helper()
		code, result := f.send("POST", path, ownerToken, body)
		if code != status || result != reply {
			t.Fatalf("version progress returned %d %s", code, result)
		}
	}
	path := "/api/media-versions/film/progress"
	post(path, `{"itemId":"film","fileId":"movie","position":3,"duration":60,"completed":false,"sessionKey":"version-test-session"}`, 200, `{"ok":true}`)
	post("/api/media-versions/%66ilm/%70rogress//", `{"itemId":"film","fileId":"movie","position":0,"duration":60,"completed":false,"sessionKey":"version-test-session"}`, 200, `{"ok":true}`)
	post(path, `{"itemId":"another","fileId":"movie","position":9,"duration":60,"completed":false}`, 400, `{"error":"Unknown media item."}`)
	if count(t, f.fixture, `SELECT COUNT(*) FROM progress p JOIN media_version_progress v ON p.profile_id=v.profile_id AND p.item_id=v.item_id
		WHERE v.file_id='movie' AND p.position=0 AND v.position=0 AND p.activity_order=2 AND v.progress_order=p.activity_order`) != 1 {
		t.Fatal("the item and version progress did not share their order")
	}
	if count(t, f.fixture, "SELECT COUNT(*) FROM viewing_sessions WHERE session_key='version-test-session' AND position=3") != 1 {
		t.Fatal("a zero position was recorded as viewing")
	}
}

func TestVODVersionProgressRechecksTheGrantAfterAdmittingTheRequest(t *testing.T) {
	f := newVodFixture(t)
	segment, _, grant := seedReviewedVersionProgress(t, f)
	body := `{"itemId":"range-item","fileId":"combined","segmentId":"` + segment + `","grant":"` + grant + `","position":3,"duration":10,"completed":false,"sessionKey":"review-test-session"}`
	request := httptest.NewRequest(http.MethodPost, "http://lantern.test/api/media-versions/show/progress", strings.NewReader(body))
	request.Header.Set("X-Lantern-Request", "1")
	request.AddCookie(&http.Cookie{Name: "lantern_device", Value: ownerToken})
	handler, claimed := f.router.Claim(request)
	if !claimed {
		t.Fatal("lanternd handed a reviewed timeline to Node")
	}
	storetest.Exec(t, f.raw, "DELETE FROM episode_segment_grants WHERE token_hash=?", api.Digest(grant))
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != 409 || response.Body.String() != `{"error":"`+wrongSegmentGrant+`"}` {
		t.Fatalf("revoked version progress returned %d %s", response.Code, response.Body)
	}
	if count(t, f.fixture, "SELECT (SELECT COUNT(*) FROM progress)+(SELECT COUNT(*) FROM episode_segment_progress)+(SELECT COUNT(*) FROM viewing_sessions)") != 0 {
		t.Fatal("the revoked grant left a partial progress or viewing row")
	}
}

func seedReviewedVersionProgress(t *testing.T, f *vodFixture) (string, string, string) {
	t.Helper()
	rangeID, partsID, grant := strings.Repeat("a", 32), strings.Repeat("b", 32), strings.Repeat("d", 48)
	fixtures := []string{
		"INSERT INTO titles (id,name,kind,age_rating) VALUES ('show','Show','series',12)",
		"INSERT INTO episodes (id,title_id,season,number,name) VALUES ('part-item','show',1,2,'Part item'),('range-item','show',1,3,'Range item')",
		"INSERT INTO files (id,title_id,path,mime,library_id) VALUES ('combined','show','combined.mp4','video/mp4','films')",
		"INSERT INTO files (id,title_id,episode_id,path,mime,library_id) VALUES ('member-a','show','part-item','member-a.mp4','video/mp4','films')",
	}
	for _, statement := range fixtures {
		storetest.Exec(t, f.raw, statement)
	}
	clock := vod.ReviewedTimeline{Version: 1, Duration: 10,
		Video: vod.ReviewedVideo{Index: 0, Codec: "h264", Width: 640, Height: 360, TBNum: 1, TBDen: 1000, FPSNum: 24, FPSDen: 1, Frames: 240},
		Audio: []vod.ReviewedAudio{{Index: 1, Codec: "aac", SampleRate: 48000, Channels: 2, TBNum: 1, TBDen: 1000, EndPts: 10000}}, Subtitles: []vod.ReviewedSubtitle{}}
	timeline, err := json.Marshal(clock)
	if err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, f.raw, `INSERT INTO combined_episode_sets VALUES
		('combined-set','combined','show','films','library','combined.mp4','1','2','3','4',?,'range-digest',1,'owner','home','preview',NULL,'{}',1)`, string(timeline))
	storetest.Exec(t, f.raw, `INSERT INTO episode_file_segments VALUES
		(?,'combined-set',1,'show','range-item',0,240,0,10,'{}')`, rangeID)
	storetest.Exec(t, f.raw, `INSERT INTO episode_part_sets VALUES
		(?,'show','part-item',2,'{"duration":10}','parts-digest','{}','{}',1,'owner','home','review','review-digest',1)`, partsID)
	storetest.Exec(t, f.raw, `INSERT INTO episode_part_members VALUES
		(?,1,'member-a',1,'films','library','member-a.mp4','1','2','3','4','provenance','{}')`, partsID)
	storetest.Exec(t, f.raw, `INSERT INTO episode_segment_grants VALUES
		(?,'owner',?,?,'combined','show','range-item','range-digest',?,?)`,
		api.Digest(grant), api.Digest(ownerToken), rangeID, now, now+1000)
	storetest.Exec(t, f.raw, `INSERT INTO episode_part_grants VALUES
		(?,'owner',?,?,'show','part-item','parts-digest',?,?)`,
		api.Digest(grant), api.Digest(ownerToken), partsID, now, now+1000)
	return rangeID, partsID, grant
}

func TestVODReviewedVersionProgressBindsTheGrantAndViewing(t *testing.T) {
	f := newVodFixture(t)
	rangeID, partsID, grant := seedReviewedVersionProgress(t, f)
	path := "/api/media-versions/show/progress"
	rangeBody := `{"itemId":"range-item","fileId":"combined","segmentId":"` + rangeID + `","grant":"` + grant + `","position":3,"duration":10,"completed":false,"sessionKey":"review-test-session"}`
	partsBody := `{"itemId":"part-item","fileId":"member-a","partsId":"` + partsID + `","grant":"` + grant + `","position":9,"duration":10,"completed":true,"sessionKey":"review-test-session"}`
	check := func(token, body string, status int, reply string) {
		t.Helper()
		code, result := f.send("POST", path, token, body)
		if code != status || result != reply {
			t.Fatalf("reviewed progress returned %d %s", code, result)
		}
	}
	check(memberToken, rangeBody, 409, `{"error":"`+wrongSegmentGrant+`"}`)
	check(ownerToken, rangeBody, 200, `{"ok":true}`)
	check(ownerToken, partsBody, 409, `{"error":"`+wrongVersionHistory+`"}`)
	check(ownerToken, strings.ReplaceAll(partsBody, "review-test-session", "second-review-session"), 200, `{"ok":true}`)
	if count(t, f.fixture, `SELECT COUNT(*) FROM progress p JOIN episode_segment_progress v ON p.profile_id=v.profile_id AND p.item_id=v.item_id
		WHERE p.position=3 AND v.position=3 AND p.activity_order=v.progress_order`) != 1 {
		t.Fatal("the reviewed range did not share its ordinary progress order")
	}
	if count(t, f.fixture, `SELECT COUNT(*) FROM progress p JOIN episode_part_progress v ON p.profile_id=v.profile_id AND p.item_id=v.item_id
		WHERE p.position=9 AND v.position=9 AND p.completed=1 AND v.completed=1 AND p.activity_order=v.progress_order`) != 1 {
		t.Fatal("the joined episode did not share its ordinary progress order")
	}
	if count(t, f.fixture, "SELECT COUNT(*) FROM episode_segment_viewings") != 1 ||
		count(t, f.fixture, "SELECT COUNT(*) FROM episode_part_viewings") != 1 ||
		count(t, f.fixture, "SELECT COUNT(*) FROM media_version_progress") != 0 {
		t.Fatal("reviewed progress wrote the wrong viewing bind or version type")
	}
}
