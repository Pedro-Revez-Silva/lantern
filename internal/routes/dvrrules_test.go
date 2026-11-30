package routes

import (
	"net/http"
	"sync"
	"testing"

	"lantern/internal/jsdate"
	"lantern/internal/store/storetest"
)

func (f *captureFixture) ruleGuide() {
	f.t.Helper()
	f.live.env.tv.Guide = "guide-fixture"
	f.live.catalog.keys = f.live.env
	storetest.Exec(f.t, f.raw, "UPDATE accounts SET age_limit=NULL WHERE id='home'")
	storetest.Exec(f.t, f.raw, "INSERT INTO settings VALUES ('tv_guide_source',?)", f.live.env.guideKey)
	storetest.Exec(f.t, f.raw, "INSERT INTO tv_guide_channels (id,name) VALUES ('playlist-family','Family fixture')")
}

func (f *captureFixture) guideRuleAiring(id, title string, start, end int64, newness string) {
	f.t.Helper()
	from, _ := jsdate.ISOString(float64(start))
	to, _ := jsdate.ISOString(float64(end))
	storetest.Exec(f.t, f.raw, "INSERT INTO tv_programmes (id,channel_id,title,description,starts_at,ends_at,category) VALUES (?,?,?,'An airing',?,?,'')", id, f.channel, title, from, to)
	if newness != "" {
		ns := digestText("guide-episode-evidence:" + f.live.env.guideKey + ":playlist-family")[:32]
		storetest.Exec(f.t, f.raw, "INSERT INTO tv_programme_episode_evidence (programme_id,namespace,newness,evidence) VALUES (?,?,?,'{}')", id, ns, newness)
	}
}

func TestDVRRulesCreateOneRecordingAndRecheckNewOnlyEvidence(t *testing.T) {
	f := newCaptureFixture(t, func(_ http.ResponseWriter, r *http.Request) { t.Error("unexpected provider request", r.URL.Path) })
	f.ruleGuide()
	f.guideRuleAiring("reviewed-new", "Family   ＮＥＷＳ", now+300000, now+390000, "new")
	f.guideRuleAiring("reviewed-repeat", "Family News", now+500000, now+620000, "repeat")
	d := f.mountTunerRoutes()
	body := `{"channelId":"` + f.channel + `","title":" family news ","airingPolicy":"guide-new-only","priority":71,"paddingBeforeSeconds":5}`
	out := f.tunerRequest("POST", "dvr-rules", ownerToken, body, 201)
	if out["scheduledCount"] != float64(1) || out["title"] != "family news" || out["airingPolicy"] != ruleAiringsNew {
		t.Fatal(out)
	}
	id := out["id"].(string)
	matches := out["matches"].([]any)
	if len(matches) != 2 || matches[0].(map[string]any)["state"] != "scheduled" || matches[1].(map[string]any)["message"] != dvrGuideRepeat {
		t.Fatal(out)
	}
	var count int
	verifyCount := func(n int) {
		t.Helper()
		if err := f.raw.QueryRow("SELECT count(*) FROM dvr_recordings").Scan(&count); err != nil || count != n {
			t.Fatal(count, err)
		}
	}
	verifyCount(1)
	var priority, from int64
	var savedRule string
	if err := f.raw.QueryRow(`SELECT r.priority,r.starts_at,g.rule_id FROM dvr_recordings r
		JOIN dvr_recording_guide_policy g ON g.recording_id=r.id`).Scan(&priority, &from, &savedRule); err != nil || priority != 71 || from != now+295000 || savedRule != id {
		t.Fatal(priority, from, savedRule, err)
	}
	var evaluated sync.WaitGroup
	for range 4 {
		evaluated.Go(func() {
			if _, err := d.DispatchRule(t.Context(), id); err != nil {
				t.Error(err)
			}
		})
	}
	evaluated.Wait()
	verifyCount(1)
	owner := f.tunerRequest("POST", "dvr-rules/"+id, ownerToken, `{"priority":88,"expectedRevision":1}`, 200)
	if owner["priority"] != float64(88) || owner["revision"] != float64(2) {
		t.Fatal(owner)
	}
	f.tunerRequest("POST", "dvr-rules/"+id, ownerToken, `{"priority":2,"expectedRevision":1}`, 409)
	f.tunerRequest("POST", "dvr-rules/"+id, ownerToken, `{"enabled":false,"cancelScheduled":true,"expectedRevision":2}`, 200)
	verifyCount(1)
	var stopped string
	if err := f.raw.QueryRow("SELECT state FROM dvr_recordings").Scan(&stopped); err != nil || stopped != "cancelled" {
		t.Fatal(stopped, err)
	}
	f.tunerRequest("POST", "dvr-rules/"+id+"/evaluate", ownerToken, `{}`, 409)
	f.tunerRequest("POST", "dvr-rules/"+id, ownerToken, `{"enabled":true,"expectedRevision":3}`, 200)
	verifyCount(2)
	f.tunerRequest("POST", "dvr-rules/"+id+"/delete", ownerToken, `{"cancelScheduled":true,"expectedRevision":4}`, 200)
	f.tunerRequest("GET", "dvr-rules/"+id, ownerToken, "", 404)
	verifyCount(2)
}

func TestDVRRulesRecoverNodePendingMatchAndKeepViewerStoppedAiring(t *testing.T) {
	f := newCaptureFixture(t, func(_ http.ResponseWriter, r *http.Request) { t.Error("unexpected provider request", r.URL.Path) })
	f.ruleGuide()
	f.guideRuleAiring("airing", "News", now+300000, now+390000, "")
	d := f.mountTunerRoutes()
	storetest.Exec(t, f.raw, `INSERT INTO dvr_rules (id,profile_id,channel_id,title,title_key,source_key,created_at,updated_at)
		VALUES ('existing','owner',?,'News','news',?,?,?)`, f.channel, f.binding, now, now)
	f.seedRecording(dvrTestRecording, "scheduled", now+300000, now+390000, 0, "")
	storetest.Exec(t, f.raw, "UPDATE dvr_recordings SET programme_id='airing' WHERE id=?", dvrTestRecording)
	storetest.Exec(t, f.raw, `INSERT INTO dvr_rule_matches (id,rule_id,programme_id,title,starts_at,ends_at,
		state,claim,revision,created_at,updated_at) VALUES ('legacy-match','existing','airing','News',?,?,'pending','legacy-claim',1,?,?)`,
		now+300000, now+390000, now, now)
	if _, err := d.DispatchRule(t.Context(), "existing"); err != nil {
		t.Fatal(err)
	}
	var state, recording string
	if err := f.raw.QueryRow("SELECT state,recording_id FROM dvr_rule_matches WHERE id='legacy-match'").Scan(&state, &recording); err != nil ||
		state != "scheduled" || recording != dvrTestRecording {
		t.Fatal(state, recording, err)
	}
	storetest.Exec(t, f.raw, "UPDATE dvr_recordings SET state='cancelled' WHERE id=?", dvrTestRecording)
	checked, err := d.DispatchRule(t.Context(), "existing")
	if err != nil || checked.Scheduled != 0 {
		t.Fatal(checked, err)
	}
	storetest.Exec(t, f.raw, "UPDATE profiles SET can_record=0 WHERE id='owner'")
	checked, err = d.DispatchRule(t.Context(), "existing")
	if err != nil || checked.Blocked != 1 {
		t.Fatal(checked, err)
	}
}
