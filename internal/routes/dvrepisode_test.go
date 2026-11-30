package routes

import (
	"net/http"
	"strings"
	"sync/atomic"
	"testing"

	"lantern/internal/store/storetest"
)

const episodeTestRule = "41000000000000000000000000000000"

func (f *captureFixture) episodeFixture() {
	f.t.Helper()
	f.ruleGuide()
	storetest.Exec(f.t, f.raw, "INSERT INTO titles (id,name,kind,age_rating) VALUES ('series','Family Series','series',6)")
	storetest.Exec(f.t, f.raw, "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('episode','series',1,2,'Episode Name')")
	namespace := digestText("guide-episode-evidence:" + f.live.env.guideKey + ":playlist-family")[:32]
	for index, id := range []string{"first", "second"} {
		start := now + int64((index+1)*300000)
		f.guideRuleAiring(id, "Guide title", start, start+90000, "new")
		storetest.Exec(f.t, f.raw, `UPDATE tv_programme_episode_evidence SET evidence=? WHERE programme_id=?`,
			`{"coordinates":{"status":"absent"},"identifiers":[{"system":"dd_progid","value":"EP000000010002"}]}`, id)
	}
	key := episodeIdentityKey(namespace, scopedEpisodeIdentifier{system: "dd_progid", value: "EP00000001.0002"})
	storetest.Exec(f.t, f.raw, `INSERT INTO dvr_episode_links
		(id,identity_key,namespace,system,value,identity_class,guard,title_id,episode_id,native_season,native_number,guide_title,
		guide_episode,state,change_id,actor_id,created_at)
		VALUES ('reviewed-link',?,?,'dd_progid','EP00000001.0002','schedules-direct-episode',?,
			'series','episode',1,2,'Guide title','','current','old-change','owner',?)`, key, namespace,
		`{"status":"absent","season":null,"episode":null,"part":null}`, now)
	storetest.Exec(f.t, f.raw, `INSERT INTO dvr_episode_rules (id,profile_id,title_id,scope,priority,created_at,updated_at)
		VALUES (?,'owner','series','all',73,?,?)`, episodeTestRule, now, now)
	storetest.Exec(f.t, f.raw, "INSERT INTO dvr_episode_rule_channels VALUES (?,?,?)", episodeTestRule, f.channel, f.binding)
}

func TestDVREpisodeRuleUsesReviewedIdentityToCoverLaterAiring(t *testing.T) {
	f := newCaptureFixture(t, func(http.ResponseWriter, *http.Request) { t.Error("unexpected provider open") })
	f.episodeFixture()
	d := f.mountTunerRoutes()
	evaluated, err := d.DispatchEpisodeRule(t.Context(), episodeTestRule)
	if err != nil || evaluated.Scheduled != 1 || evaluated.Duplicates != 1 {
		t.Fatal(evaluated, err)
	}
	var claim, episode, programme, source string
	if err := f.raw.QueryRow("SELECT recording_id,episode_id,programme_id,source_key FROM dvr_recording_episode_identity").
		Scan(&claim, &episode, &programme, &source); err != nil || episode != "episode" || programme != "first" || source != f.binding {
		t.Fatal(claim, episode, programme, source, err)
	}
	evaluated, err = d.DispatchEpisodeRule(t.Context(), episodeTestRule)
	if err != nil || evaluated.Scheduled != 0 || evaluated.Duplicates != 1 {
		t.Fatal(evaluated, err)
	}
	out := f.tunerRequest("GET", "dvr-episodes/rules/"+episodeTestRule, ownerToken, "", 200)
	if out["scheduledCount"] != float64(1) {
		t.Fatal(out)
	}
	matches := out["matches"].([]any)
	if len(matches) != 2 {
		t.Fatal(out)
	}
	first, second := matches[0].(map[string]any), matches[1].(map[string]any)
	if first["recordingId"] != claim || second["recordingId"] != claim || second["message"] != episodeAlreadyClaimed {
		t.Fatal(out)
	}
	native := first["episode"].(map[string]any)
	if native["episodeId"] != "episode" || native["season"] != float64(1) || native["number"] != float64(2) {
		t.Fatal(first)
	}
	f.tunerRequest("POST", "dvr-episodes/rules/"+episodeTestRule+"/disable", ownerToken, `{"expectedRevision":1,"cancelScheduled":true}`, 200)
	var state string
	if err := f.raw.QueryRow("SELECT state FROM dvr_recordings WHERE id=?", claim).Scan(&state); err != nil || state != "cancelled" {
		t.Fatal(state, err)
	}
}

func TestDVRCaptureRejectsAReviewedEpisodeWhoseGuideIdentityDrifted(t *testing.T) {
	var opens atomic.Int32
	f := newCaptureFixture(t, func(http.ResponseWriter, *http.Request) { opens.Add(1) })
	f.episodeFixture()
	d := f.mountTunerRoutes()
	if _, err := d.DispatchEpisodeRule(t.Context(), episodeTestRule); err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, f.raw, `UPDATE tv_programme_episode_evidence SET evidence=? WHERE programme_id='first'`,
		`{"coordinates":{"status":"listed","season":1,"episode":2},"identifiers":[{"system":"dd_progid","value":"EP00000001.0002"}]}`)
	f.clock.Store(now + 300000)
	var recording string
	if err := f.raw.QueryRow("SELECT recording_id FROM dvr_recording_episode_identity").Scan(&recording); err != nil {
		t.Fatal(err)
	}
	if started, err := d.Dispatch(t.Context(), recording); err != nil || !started {
		t.Fatal(started, err)
	}
	waitDVR(t, func() bool {
		var state string
		err := f.raw.QueryRow("SELECT state FROM dvr_recordings WHERE id=?", recording).Scan(&state)
		return err == nil && state == "blocked"
	})
	var reason, message string
	if err := f.raw.QueryRow(`SELECT i.refused_reason,r.message FROM dvr_recording_episode_identity i
		JOIN dvr_recordings r ON r.id=i.recording_id WHERE i.recording_id=?`, recording).Scan(&reason, &message); err != nil ||
		reason != episodeGuideDrift || !strings.Contains(message, reason) || opens.Load() != 0 {
		t.Fatal(reason, message, opens.Load(), err)
	}
}
