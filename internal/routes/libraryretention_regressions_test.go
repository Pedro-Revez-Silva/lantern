package routes

import (
	"io"
	"log/slog"
	"os"
	"testing"
	"time"

	"lantern/internal/store/storetest"
)

func libraryRetentionRegressionFixture(t *testing.T) (quarantineTestFixture, *libraryCleanup) {
	t.Helper()
	f := newQuarantineTestFixture(t)
	for i := 0; i < 10; i++ {
		status, body := f.request("GET", "status", ownerToken, "")
		policy := cleanupObject(t, status, body, 200)["policy"].(map[string]any)
		if policy["localCutover"] == "complete" {
			break
		}
		if i == 9 {
			t.Fatal("strict admission never completed")
		}
	}
	request := func(method, suffix, token, body string) (int, string) {
		return f.f.send(method, "/api/"+libraryRetentionPath+"/"+suffix, token, body)
	}
	id, confirm := cleanupReview(t, request, "policy-previews",
		`{"action":"configure","expectedRevision":0,"basis":"all-visible-profiles-completed","days":30,"mode":"propose","libraries":["films"]}`)
	status, body := request("POST", "policy-previews/"+id+"/confirm", ownerToken, confirm)
	cleanupObject(t, status, body, 200)
	c := &NewServices(f.f.env).libraryCleanup
	c.drained = make(chan struct{})
	close(c.drained)
	return f, c
}

func TestLibraryRetentionPreservesStoredFractionalDays(t *testing.T) {
	f, c := libraryRetentionRegressionFixture(t)
	storetest.Exec(t, f.f.raw, "UPDATE library_retention_policy SET days=30.5")
	completion := int64(now) - 30*libraryRetentionDay - libraryRetentionDay/4
	storetest.Exec(t, f.f.raw, "INSERT INTO media_version_progress VALUES ('owner','source','film','film',100,100,1,1,?),('member','source','film','film',100,100,1,2,?)", completion, completion)
	pass, err := c.runLibraryRetentionPass(t.Context(), f.f.kernel, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil || pass.outcome != "complete" || pass.proposed != 0 || count(t, f.f, "SELECT count(*) FROM library_retention_proposal_items") != 0 {
		t.Fatalf("30.25-day-old completion must not pass a 30.5-day cutoff: %+v, %v", pass, err)
	}
	if file, err := os.ReadFile(f.source); err != nil || string(file) != "reviewed film" {
		t.Fatalf("source file changed: %q, %v", file, err)
	}
}

func TestLibraryRetentionRequiresExactStoredCompletion(t *testing.T) {
	f, c := libraryRetentionRegressionFixture(t)
	completion := int64(now) - 90*libraryRetentionDay
	storetest.Exec(t, f.f.raw, "INSERT INTO media_version_progress VALUES ('owner','source','film','film',100,100,1.5,1,?),('member','source','film','film',100,100,1,2,?)", completion, completion)
	pass, err := c.runLibraryRetentionPass(t.Context(), f.f.kernel, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil || pass.outcome != "complete" || pass.proposed != 0 || count(t, f.f, "SELECT count(*) FROM library_retention_proposal_items") != 0 {
		t.Fatalf("a non-1 stored completion flag must not qualify: %+v, %v", pass, err)
	}
	if file, err := os.ReadFile(f.source); err != nil || string(file) != "reviewed film" {
		t.Fatalf("source file changed: %q, %v", file, err)
	}
}

func TestLibraryRetentionHonorsNewerStoredOrdinaryProgress(t *testing.T) {
	f, c := libraryRetentionRegressionFixture(t)
	completion := int64(now) - 90*libraryRetentionDay
	storetest.Exec(t, f.f.raw, "INSERT INTO media_version_progress VALUES ('owner','source','film','film',100,100,1,1,?),('member','source','film','film',100,100,1,2,?)", completion, completion)
	stopped := time.UnixMilli(completion + 1000).UTC().Format(time.RFC3339)
	storetest.Exec(t, f.f.raw, "INSERT INTO progress(profile_id,item_id,title_id,position,duration,completed,updated_at,activity_order) VALUES ('owner','film','film',10,100,0,?,1.5)", stopped)
	pass, err := c.runLibraryRetentionPass(t.Context(), f.f.kernel, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil || pass.outcome != "complete" || pass.proposed != 0 || count(t, f.f, "SELECT count(*) FROM library_retention_proposal_items") != 0 {
		t.Fatalf("newer partial progress must supersede the completion: %+v, %v", pass, err)
	}
	if file, err := os.ReadFile(f.source); err != nil || string(file) != "reviewed film" {
		t.Fatalf("source file changed: %q, %v", file, err)
	}
}

func TestFreshInactiveLibraryRetentionUsesIdlePolling(t *testing.T) {
	f := newQuarantineTestFixture(t)
	c := &NewServices(f.f.env).libraryCleanup
	delay, err := c.checkLibraryRetentionDue(t.Context(), f.f.kernel, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil || delay != time.Hour {
		t.Fatalf("fresh inactive retention should poll hourly, got %v, %v", delay, err)
	}
}

func TestLibraryRetentionPolicyPreviewUsesFractionalExpiry(t *testing.T) {
	f, _ := libraryRetentionRegressionFixture(t)
	request := func(method, suffix, token, body string) (int, string) {
		return f.f.send(method, "/api/"+libraryRetentionPath+"/"+suffix, token, body)
	}
	id, ack := cleanupReview(t, request, "policy-previews", `{"action":"disable","expectedRevision":1}`)
	storetest.Exec(t, f.f.raw, "UPDATE library_retention_policy_previews SET expires_at=? WHERE id=?", float64(now)+0.5, id)
	status, body := request("POST", "policy-previews/"+id+"/confirm", ownerToken, ack)
	cleanupObject(t, status, body, 200)
}
