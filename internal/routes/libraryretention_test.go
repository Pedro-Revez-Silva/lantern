package routes

import (
	"fmt"
	"log/slog"
	"os"
	"strings"
	"testing"

	"lantern/internal/store/storetest"
)

func TestLibraryRetentionRequiresEveryVisibleProfilesExactCompletion(t *testing.T) {
	f := newQuarantineTestFixture(t)
	c := &NewServices(f.f.env).libraryCleanup
	c.drained = make(chan struct{})
	close(c.drained)
	request := func(method, path, input string) (int, string) {
		return f.f.send(method, "/api/"+libraryRetentionPath+"/"+path, ownerToken, input)
	}
	for i := 0; i < 10; i++ {
		status, body := request("GET", "status", "")
		value := cleanupObject(t, status, body, 200)
		reasons := value["prerequisites"].([]any)
		if len(reasons) == 0 {
			break
		}
		if i == 9 {
			t.Fatal(reasons)
		}
	}
	id, confirmation := cleanupReview(t, func(method, path, token, input string) (int, string) { return request(method, path, input) }, "policy-previews",
		`{"action":"configure","expectedRevision":0,"basis":"all-visible-profiles-completed","days":30,"mode":"propose","libraries":["films"]}`)
	status, body := request("POST", "policy-previews/"+id+"/confirm", confirmation)
	cleanupObject(t, status, body, 200)
	completion := int64(now) - 90*libraryRetentionDay
	storetest.Exec(t, f.f.raw, "INSERT INTO media_version_progress VALUES ('owner','source','film','film',95,100,1,1,?)", completion)
	logger := slog.New(slog.NewTextHandler(os.Stderr, nil))
	pass, err := c.runLibraryRetentionPass(t.Context(), f.f.kernel, logger)
	if err != nil || pass.outcome != "complete" || pass.proposed != 0 {
		t.Fatal(pass.outcome, pass.proposed, err)
	}
	storetest.Exec(t, f.f.raw, "INSERT INTO media_version_progress VALUES ('member','source','film','film',100,100,1,2,?)", completion)
	pass, err = c.runLibraryRetentionPass(t.Context(), f.f.kernel, logger)
	if err != nil || pass.outcome != "complete" || pass.proposed != 1 {
		t.Fatal(pass.outcome, pass.proposed, err)
	}
	status, body = request("GET", "proposals", "")
	proposals := cleanupObject(t, status, body, 200)["proposals"].([]any)
	proposal := proposals[0].(map[string]any)["id"].(string)
	status, body = request("GET", "proposals/"+proposal, "")
	item := cleanupObject(t, status, body, 200)["items"].([]any)[0].(map[string]any)
	if item["eligible"] != true || item["profiles"] != float64(2) {
		t.Fatal(item)
	}
	evidence := item["evidence"].(string)
	id, confirmation = cleanupReview(t, func(method, path, token, input string) (int, string) { return request(method, path, input) },
		"review-previews", fmt.Sprintf(`{"proposalId":%q,"items":[{"groupId":"source","evidence":%q}]}`, proposal, evidence))
	storetest.Exec(t, f.f.raw, "UPDATE media_version_progress SET completed=0,position=10 WHERE profile_id='member'")
	status, body = request("POST", "review-previews/"+id+"/confirm", confirmation)
	if status != 409 || !strings.Contains(body, "Not every profile who can see it completed it") {
		t.Fatal(status, body)
	}
	status, body = request("GET", "reviews/"+id, "")
	if review := cleanupObject(t, status, body, 200); review["state"] != "refused" || review["receipt"] != nil {
		t.Fatal(review)
	}
	for path, want := range map[string]string{f.source: "reviewed film", f.spill: "unrelated film"} {
		if data, err := os.ReadFile(path); err != nil || string(data) != want {
			t.Fatalf("%s changed: %q, %v", path, data, err)
		}
	}
}
