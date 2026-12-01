package routes

import (
	"fmt"
	"strings"
	"testing"

	"lantern/internal/store/storetest"
)

func TestRecordingRetentionProposesThenHidesThroughReviewedLifecycle(t *testing.T) {
	f, services, lifecycle := cleanupFixture(t)
	req := func(method, path, token, body string) (int, string) {
		return f.send(method, "/api/"+recordingRetentionPath+"/"+path, token, body)
	}
	status, body := req("GET", "status", ownerToken, "")
	if obj := cleanupObject(t, status, body, 200); obj["lastPass"] != nil || !strings.Contains(body, `"hide-policy-off"`) {
		t.Fatal(body)
	}
	id, confirm := cleanupReview(t, lifecycle, "policy-previews", `{"action":"enable","expectedRevision":0}`)
	status, body = lifecycle("POST", "policy-previews/"+id+"/confirm", ownerToken, confirm)
	_ = cleanupObject(t, status, body, 200)
	storetest.Exec(t, f.raw, "INSERT INTO dvr_progress (profile_id,recording_id,position,duration,completed,updated_at) VALUES ('owner',?,100,100,1,?)", writeRecording, now-30*recordingRetentionDay)
	policy := func(revision int, mode string) {
		t.Helper()
		value := fmt.Sprintf(`{"action":"configure","expectedRevision":%d,"basis":"completion","days":14,"mode":%q,"owners":["owner"]}`, revision, mode)
		id, confirm := cleanupReview(t, req, "policy-previews", value)
		if mode == "hide" {
			status, body := req("POST", "policy-previews/"+id+"/confirm", ownerToken, confirm)
			expect(t, status, body, 400, cleanupError("Acknowledge automatic hiding before turning it on."))
			confirm = strings.TrimSuffix(confirm, "}") + `,"automaticHide":true}`
		}
		status, body := req("POST", "policy-previews/"+id+"/confirm", ownerToken, confirm)
		if obj := cleanupObject(t, status, body, 200); obj["appliedRevision"] != float64(revision+1) || obj["replayed"] != false {
			t.Fatal(body)
		}
	}
	policy(0, "propose")
	run, err := services.cleanup.runRetentionPass(t.Context(), f.kernel)
	if err != nil || run.Outcome != "complete" || run.Proposed != 1 || run.Hidden != 0 {
		t.Fatalf("proposal pass %+v: %v", run, err)
	}
	status, body = req("GET", "proposals", ownerToken, "")
	proposal := cleanupObject(t, status, body, 200)["proposals"].([]any)[0].(map[string]any)["id"].(string)
	status, body = req("GET", "proposals/"+proposal, ownerToken, "")
	if item := cleanupObject(t, status, body, 200)["items"].([]any)[0].(map[string]any); item["eligible"] != true {
		t.Fatal(body)
	}
	review, reviewConfirm := cleanupReview(t, req, "review-previews", fmt.Sprintf(`{"proposalId":%q,"items":[{"id":%q,"revision":0}]}`, proposal, writeRecording))
	status, body = req("POST", "review-previews/"+review+"/confirm", ownerToken, reviewConfirm)
	obj := cleanupObject(t, status, body, 200)
	hide := obj["operation"].(map[string]any)["id"].(string)
	status, body = req("POST", "review-previews/"+review+"/confirm", ownerToken, reviewConfirm)
	if cleanupObject(t, status, body, 200)["replayed"] != true {
		t.Fatal(body)
	}
	id, confirm = cleanupReview(t, lifecycle, "recovery-previews",
		fmt.Sprintf(`{"operationId":%q,"items":[{"id":%q,"revision":1}]}`, hide, writeRecording))
	status, body = lifecycle("POST", "recovery-previews/"+id+"/confirm", ownerToken, confirm)
	_ = cleanupObject(t, status, body, 200)
	policy(1, "hide")
	run, err = services.cleanup.runRetentionPass(t.Context(), f.kernel)
	if err != nil || run.Outcome != "complete" || run.Hidden != 1 || run.Proposed != 0 {
		t.Fatalf("automatic pass %+v: %v", run, err)
	}
	status, body = lifecycle("GET", "recordings/"+writeRecording, ownerToken, "")
	if cleanupObject(t, status, body, 200)["state"] != "hidden" {
		t.Fatal(body)
	}
	if count(t, f, "SELECT COUNT(*) FROM recording_retention_reviews WHERE kind='automatic' AND state='applied'") != 1 ||
		count(t, f, "SELECT COUNT(*) FROM dvr_fragments") != 1 || count(t, f, "SELECT COUNT(*) FROM dvr_progress") != 1 ||
		count(t, f, "SELECT COUNT(*) FROM media_claims") != 0 {
		t.Fatal("automatic review did not settle cleanly")
	}
}

func TestRecordingRetentionRefusesRecentOtherProfileProgress(t *testing.T) {
	f, services, lifecycle := cleanupFixture(t)
	req := func(method, path, token, body string) (int, string) {
		return f.send(method, "/api/"+recordingRetentionPath+"/"+path, token, body)
	}
	id, confirm := cleanupReview(t, lifecycle, "policy-previews", `{"action":"enable","expectedRevision":0}`)
	status, body := lifecycle("POST", "policy-previews/"+id+"/confirm", ownerToken, confirm)
	_ = cleanupObject(t, status, body, 200)
	id, confirm = cleanupReview(t, req, "policy-previews", `{"action":"configure","expectedRevision":0,"basis":"completion","days":14,"mode":"propose","owners":["owner"]}`)
	status, body = req("POST", "policy-previews/"+id+"/confirm", ownerToken, confirm)
	_ = cleanupObject(t, status, body, 200)
	storetest.Exec(t, f.raw, "INSERT INTO dvr_progress(profile_id,recording_id,position,duration,completed,updated_at) VALUES ('owner',?,100,100,1,?),('member',?,20,100,0,?)", writeRecording, now-30*recordingRetentionDay, writeRecording, now)
	out, err := services.cleanup.runRetentionPass(t.Context(), f.kernel)
	if err != nil || out.Outcome != "complete" || out.Proposed != 0 || out.Examined != 1 {
		t.Fatalf("recent view was proposed %+v: %v", out, err)
	}
}
