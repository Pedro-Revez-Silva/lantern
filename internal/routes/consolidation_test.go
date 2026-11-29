package routes

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"lantern/internal/store/storetest"
)

func TestConsolidationRecompilesReviewedFactsAndPreservesEpisodes(t *testing.T) {
	f, root, _ := newScanFixture(t, "", false)
	storetest.Exec(t, f.raw, "UPDATE accounts SET age_limit=NULL WHERE id='home'")
	survivor := scanWriteFixture(t, root, "Survivor S01E01.mkv")
	absorbed := scanWriteFixture(t, root, "Duplicate S01E02.mkv")
	scanPost(t, f, "{}", 200)
	idOf := func(path string) string {
		t.Helper()
		var id string
		if err := f.raw.QueryRow("SELECT title_id FROM files WHERE path=?", path).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	a, b := idOf(survivor), idOf(absorbed)
	storetest.Exec(t, f.raw, "UPDATE titles SET age_rating=12 WHERE id=?", a)
	storetest.Exec(t, f.raw, "INSERT INTO favorites (profile_id,title_id) VALUES ('owner',?),('owner',?)", a, b)
	const prefix = "/api/manage/title-consolidations"
	post := func(endpoint, payload string, status int) string {
		t.Helper()
		got, raw := f.send(http.MethodPost, prefix+endpoint, ownerToken, payload)
		if got != status {
			t.Fatalf("%s: %d %s, want %d", endpoint, got, raw, status)
		}
		return raw
	}
	input := fmt.Sprintf(`{"survivorId":%q,"absorbedIds":[%q]}`, a, b)
	preview := func() consolidationPlan {
		t.Helper()
		var plan consolidationPlan
		if err := json.Unmarshal([]byte(post("/preview", input, 200)), &plan); err != nil {
			t.Fatal(err)
		}
		return plan
	}
	storetest.Exec(t, f.raw, "CREATE TABLE other_catalogue (name TEXT)")
	storetest.Exec(t, f.raw, "INSERT INTO other_catalogue VALUES (?)", b+":4")
	conflict := preview()
	if conflict.CanConfirm || len(conflict.Conflicts) != 1 || conflict.Conflicts[0].Code != "unknown-reference" {
		t.Fatal(conflict)
	}
	storetest.Exec(t, f.raw, "DELETE FROM other_catalogue")
	plan := preview()
	if !plan.CanConfirm || len(plan.Warnings) != 1 || len(plan.Merged) != 1 || len(plan.Digest) != 64 {
		t.Fatal(plan)
	}
	request := func(digest string, acknowledge bool) string {
		return strings.TrimSuffix(input, "}") + fmt.Sprintf(`,"digest":%q,"acknowledge":%t}`, digest, acknowledge)
	}
	refused := post("", request(plan.Digest, false), 409)
	if !strings.Contains(refused, "classification changes") {
		t.Fatal(refused)
	}
	storetest.Exec(t, f.raw, "UPDATE files SET present=0 WHERE path=?", absorbed)
	refused = post("", request(plan.Digest, true), 409)
	if !strings.Contains(refused, "changed since") {
		t.Fatal(refused)
	}
	plan = preview()
	receipt := post("", request(plan.Digest, true), 200)
	if !strings.Contains(receipt, `"alreadyApplied":false`) {
		t.Fatal(receipt)
	}
	replay := post("", request(plan.Digest, true), 200)
	if !strings.Contains(replay, `"alreadyApplied":true`) {
		t.Fatal(replay)
	}
	scanAssertCount(t, f, "SELECT count(*) FROM episodes WHERE title_id=?", 2, a)
	scanAssertCount(t, f, "SELECT count(*) FROM favorites WHERE title_id=?", 1, a)
	scanAssertCount(t, f, "SELECT count(*) FROM files WHERE title_id=?", 2, a)
	scanAssertCount(t, f, "SELECT count(*) FROM title_redirects WHERE old_id=? AND title_id=?", 1, b, a)
	scanAssertCount(t, f, "SELECT count(*) FROM title_consolidations WHERE survivor_id=?", 1, a)
	status, history := f.send(http.MethodGet, prefix, ownerToken, "")
	if status != 200 || !strings.Contains(history, `"survivorName":"Survivor"`) {
		t.Fatal(status, history)
	}
}
