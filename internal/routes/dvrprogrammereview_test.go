package routes

import (
	"fmt"
	"net/http"
	"sync"
	"testing"

	"lantern/internal/store/storetest"
)

func TestDVRProgrammeReviewCommitsOnceAndRejectsChangedAiring(t *testing.T) {
	f := newCaptureFixture(t, func(http.ResponseWriter, *http.Request) { t.Error("unexpected provider open") })
	f.ruleGuide()
	f.mountTunerRoutes()
	const suffix = "-11000000000000000000000000000000"
	current := f.channel + suffix
	f.guideRuleAiring(current, "Family News", now+300000, now+360000, "")
	out := f.tunerRequest("GET", "tv/programmes/"+f.channel+"/"+current, ownerToken, "", 200)
	review := out["review"].(string)
	form := func(token string) string {
		return fmt.Sprintf(`{"programmeId":%q,"review":%q,"paddingBeforeSeconds":15,"paddingAfterSeconds":0,"priority":60}`, current, token)
	}
	storetest.Exec(t, f.raw, "UPDATE tv_programmes SET description='Provider corrected this entry' WHERE id=?", current)
	result := f.tunerRequest("POST", "recordings/"+f.channel+"/schedule", ownerToken, form(review), 409)
	if result["error"] != dvrProgrammeReviewChanged {
		t.Fatal(result)
	}
	out = f.tunerRequest("GET", "tv/programmes/"+f.channel+"/"+current, ownerToken, "", 200)
	body := form(out["review"].(string))
	var replies sync.WaitGroup
	statuses := make(chan int, 2)
	for range 2 {
		replies.Go(func() {
			status, _ := f.send("POST", "/api/recordings/"+f.channel+"/schedule", ownerToken, body)
			statuses <- status
		})
	}
	replies.Wait()
	close(statuses)
	var created, replayed int
	for status := range statuses {
		switch status {
		case 201:
			created++
		case 200:
			replayed++
		default:
			t.Fatal(status)
		}
	}
	if created != 1 || replayed != 1 {
		t.Fatal(created, replayed)
	}
	var rows, receipts int
	if err := f.raw.QueryRow(`SELECT (SELECT count(*) FROM dvr_recordings),(SELECT count(*) FROM tv_programme_review_receipts)`).Scan(&rows, &receipts); err != nil || rows != 1 || receipts != 1 {
		t.Fatal(rows, receipts, err)
	}
	response := f.tunerRequest("POST", "recordings/"+f.channel+"/schedule", ownerToken, body, 200)
	if response["reviewOutcome"] != "existing" || response["title"] != "Family News" {
		t.Fatal(response)
	}
}

func TestDVREpisodeReviewsAreReplayableAndBoundToTheGuideAndRule(t *testing.T) {
	f := newCaptureFixture(t, func(http.ResponseWriter, *http.Request) { t.Error("unexpected provider open") })
	f.episodeFixture()
	f.mountTunerRoutes()
	airing := f.channel + "-22000000000000000000000000000000"
	f.guideRuleAiring(airing, "New native episode", now+700000, now+750000, "new")
	storetest.Exec(t, f.raw, "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('other-episode','series',1,3,'Other Episode')")
	storetest.Exec(t, f.raw, "UPDATE tv_programme_episode_evidence SET evidence=? WHERE programme_id=?",
		`{"coordinates":{"status":"absent"},"identifiers":[{"system":"thetvdb.com","value":"episode/3"}],"newness":"new","premiere":false,"onScreen":null}`, airing)
	out := f.tunerRequest("POST", "dvr-episodes/links/previews", ownerToken,
		fmt.Sprintf(`{"handle":%q,"episodeId":"other-episode"}`, airing+".0"), 201)
	path := "dvr-episodes/links/previews/" + out["id"].(string) + "/confirm"
	body := fmt.Sprintf(`{"digest":%q,"acknowledge":true}`, out["digest"])
	out = f.tunerRequest("POST", path, ownerToken, body, 200)
	if out["action"] != "linked" || out["replayed"] != false {
		t.Fatal(out)
	}
	replayed := f.tunerRequest("POST", path, ownerToken, body, 200)
	if replayed["changeId"] != out["changeId"] || replayed["replayed"] != true {
		t.Fatal(replayed, out)
	}
	choices := f.tunerRequest("GET", "dvr-episodes/series/series?season=1", ownerToken, "", 200)
	if choices["linkedEpisodes"] != float64(2) || len(choices["episodes"].([]any)) != 2 {
		t.Fatal(choices)
	}
	input := fmt.Sprintf(`{"titleId":"series","channelIds":[%q],"scope":{"kind":"episodes","episodeIds":["other-episode"]},"airingPolicy":"all-airings","paddingBeforeSeconds":0,"paddingAfterSeconds":0,"priority":75}`, f.channel)
	out = f.tunerRequest("POST", "dvr-episodes/rules/previews", ownerToken, input, 201)
	path = "dvr-episodes/rules/previews/" + out["id"].(string) + "/confirm"
	body = fmt.Sprintf(`{"digest":%q,"acknowledge":true}`, out["digest"])
	out = f.tunerRequest("POST", path, ownerToken, body, 200)
	if rule := out["rule"].(map[string]any); out["outcome"] != "created" || out["replayed"] != false || rule["scheduledCount"] != float64(1) {
		t.Fatal(out)
	}
	replayed = f.tunerRequest("POST", path, ownerToken, body, 200)
	if replayed["replayed"] != true || replayed["superseded"] != false {
		t.Fatal(replayed)
	}
	var count int
	if err := f.raw.QueryRow("SELECT count(*) FROM dvr_recording_episode_identity WHERE programme_id=?", airing).Scan(&count); err != nil || count != 1 {
		t.Fatal(count, err)
	}
}
