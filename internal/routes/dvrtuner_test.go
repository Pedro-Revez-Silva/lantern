package routes

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"lantern/internal/api"
	"lantern/internal/store/storetest"
	"lantern/internal/tvsource"
)

func (f *captureFixture) mountTunerRoutes() *DVRCapture {
	f.t.Helper()
	dvr := &DVRCapture{}
	dvr.worker = newCaptureWorker(f.kernel, f.live)
	dvr.rules = newDVRRuleWorker(dvr, f.kernel)
	dvr.episodeRules = newDVRRuleWorker(dvr, f.kernel)
	dvr.episodeRules.episode = true
	routes := append(f.live.routes(), dvr.routes(f.live)...)
	router, disabled, err := api.NewRouter(f.t.Context(), f.kernel, routes, api.Selection{Groups: []string{TVPlaybackGroup, DVRCaptureGroup}})
	if err != nil || len(disabled) != 0 {
		f.t.Fatal(err, disabled)
	}
	f.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handler, ok := router.Claim(r)
		if !ok {
			w.WriteHeader(http.StatusTeapot)
			return
		}
		handler.ServeHTTP(w, r)
	}))
	f.t.Cleanup(f.server.Close)
	return dvr
}

func (f *captureFixture) tunerRequest(method, path, device, body string, want int) map[string]any {
	f.t.Helper()
	status, text := f.send(method, "/api/"+path, device, body)
	if status != want {
		f.t.Fatalf("%s %s: want %d, got %d %s", method, path, want, status, text)
	}
	var value map[string]any
	if err := json.Unmarshal([]byte(text), &value); err != nil {
		f.t.Fatal(err, text)
	}
	return value
}

func (f *captureFixture) confirmTunerMode(mode string, revision int) (string, string) {
	f.t.Helper()
	const previews = "manage/tuner-policy/previews"
	review := f.tunerRequest("POST", previews, ownerToken,
		fmt.Sprintf(`{"mode":%q,"leadSeconds":120,"expectedRevision":%d}`, mode, revision), 201)
	path := previews + "/" + review["id"].(string) + "/confirm"
	body := fmt.Sprintf(`{"digest":%q,"acknowledge":true}`, review["digest"])
	out := f.tunerRequest("POST", path, ownerToken, body, 200)
	if out["replayed"] != false || out["superseded"] != false {
		f.t.Fatal(out)
	}
	return path, body
}

func TestDVRTunerReservationRespectsEligibilityAndActorPause(t *testing.T) {
	f := newCaptureFixture(t, func(w http.ResponseWriter, r *http.Request) { t.Error("unexpected media open", r.URL.Path) })
	f.mountTunerRoutes()
	f.seedRecording(dvrTestRecording, "scheduled", now+30000, now+60000, 0, "")
	confirm, body := f.confirmTunerMode("reserve", 0)
	out := f.tunerRequest("POST", confirm, ownerToken, body, 200)
	if out["replayed"] != true || out["superseded"] != false {
		t.Fatal(out)
	}
	refusal := f.tunerRequest("POST", "tv/playback/"+f.other, ownerToken, "", 409)
	if refusal["error"] != tunerReserveRefusal {
		t.Fatal(refusal)
	}
	session := f.tunerRequest("POST", "tv/playback/"+f.channel, ownerToken, "", 200)
	f.tunerRequest("DELETE", "tv/session/"+session["id"].(string), ownerToken, "", 200)
	storetest.Exec(t, f.raw, "UPDATE dvr_recordings SET retry_at=? WHERE id=?", now+140000, dvrTestRecording)
	session = f.tunerRequest("POST", "tv/playback/"+f.other, ownerToken, "", 200)
	f.tunerRequest("DELETE", "tv/session/"+session["id"].(string), ownerToken, "", 200)
	storetest.Exec(t, f.raw, "UPDATE dvr_recordings SET retry_at=0 WHERE id=?", dvrTestRecording)
	storetest.Exec(t, f.raw, "UPDATE accounts SET is_admin=0 WHERE id='home'")
	f.tunerRequest("POST", "tv/playback/"+f.other, ownerToken, "", 200)
	storetest.Exec(t, f.raw, "UPDATE accounts SET is_admin=1 WHERE id='home'")
	out = f.tunerRequest("GET", "manage/tuner-policy", ownerToken, "", 200)
	policy := out["policy"].(map[string]any)
	if policy["mode"] != "share" || policy["savedMode"] != "reserve" || policy["revision"] != float64(2) || policy["state"] != "paused" {
		t.Fatal(out)
	}
	out = f.tunerRequest("POST", confirm, ownerToken, body, 200)
	if out["replayed"] != true || out["superseded"] != true {
		t.Fatal(out)
	}
}

func TestDVRTunerPreemptionWaitsForReadsAndKeepsReasonPrivate(t *testing.T) {
	f := newCaptureFixture(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", playlistType)
		io.WriteString(w, "#EXTM3U\n#EXT-X-ENDLIST\n")
	})
	f.mountTunerRoutes()
	session := f.tunerRequest("POST", "tv/playback/"+f.other, ownerToken, "", 200)["id"].(string)
	f.confirmTunerMode("preempt", 0)
	m := f.live.viewers
	m.mu.Lock()
	victim := m.sessions[session].slot
	victim.reads++
	m.mu.Unlock()
	readOpen := true
	defer func() {
		if readOpen {
			m.finishSlotRead(victim)
		}
	}()
	f.seedRecording(dvrTestRecording, "scheduled", now-1000, now+30000, 0, "")
	w := newCaptureWorker(f.kernel, f.live)
	if started, err := w.Dispatch(t.Context(), dvrTestRecording); err != nil || !started {
		t.Fatal(started, err)
	}
	waitDVR(t, func() bool {
		m.mu.Lock()
		defer m.mu.Unlock()
		return m.hold != nil && victim.ctx.Err() != nil
	})
	if impact := m.tunerSnapshot(now); len(impact.slots) != 2 {
		t.Fatal("closing slot and pending capture must both be charged", impact)
	}
	path := "tv/session/" + session
	if out := f.tunerRequest("POST", path, ownerToken, "", 410); out["code"] != tunerPreemptedCode {
		t.Fatal(out)
	}
	if out := f.tunerRequest("POST", path, memberToken, "", 410); out["code"] != nil {
		t.Fatal(out)
	}
	f.tunerRequest("DELETE", path, ownerToken, "", 200)
	if out := f.tunerRequest("POST", path, ownerToken, "", 410); out["code"] != nil {
		t.Fatal(out)
	}
	m.finishSlotRead(victim)
	readOpen = false
	waitDVR(t, func() bool {
		state, _, _ := f.recordingState()
		return state == "failed"
	})
	var message string
	if err := f.raw.QueryRow("SELECT message FROM dvr_recordings WHERE id=?", dvrTestRecording).Scan(&message); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(message, "No usable media") {
		t.Fatal(message)
	}
}

func TestDVRTunerPlanProtectsCapturesAndChoosesLeastDisruptiveProviderVictim(t *testing.T) {
	candidate := liveSource{channel: "recording", key: "source", group: tvsource.TunerGroup{ID: "provider", Limit: 2}}
	s := tunerSnapshot{now: now, limit: 3, groups: map[string]int{"provider": 2},
		slots: []tunerOccupancy{
			{key: "one", channel: "channel-one", source: "one", group: "provider", viewers: 4},
			{key: "two", channel: "channel-two", source: "two", group: "provider", viewers: 2},
			{key: "three", channel: "channel-three", source: "three", viewers: 1},
		}}
	if got := tunerCapturePlan(s, candidate); got.kind != "preempt" || len(got.keys) != 1 || got.keys[0] != "two" {
		t.Fatal(got)
	}
	s.slots[1].closing = true
	if got := tunerCapturePlan(s, candidate); got.kind != "wait" || len(got.keys) != 1 || got.keys[0] != "two" {
		t.Fatal(got)
	}
	s.slots[1].closing = false
	s.slots[0].protected, s.slots[1].protected = true, true
	if got := tunerCapturePlan(s, candidate); got.kind != "protected" || len(got.keys) != 0 {
		t.Fatal(got)
	}
}
