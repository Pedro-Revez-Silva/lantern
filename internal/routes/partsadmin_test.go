package routes

import (
	"encoding/json"
	"net/http"
	"path/filepath"
	"testing"

	"lantern/internal/store/storetest"
)

func TestJoinedEpisodeReviewPreservesEveryMemberAndReplays(t *testing.T) {
	f, root := newCombinedReviewFixture(t)
	storetest.Exec(t, f.raw, "UPDATE accounts SET age_limit=NULL WHERE id='home'")
	storetest.Exec(t, f.raw, "INSERT INTO titles(id,name,kind,age_rating) VALUES ('show','Show','series',12)")
	storetest.Exec(t, f.raw, "INSERT INTO episodes VALUES ('episode','show',1,1,'One episode')")
	for _, name := range []string{"one", "two"} {
		path := filepath.Join(root, name+".mp4")
		realMovie(t, path)
		stat, err := statPath(path)
		if err != nil {
			t.Fatal(err)
		}
		id := scanIdentityOf(stat)
		storetest.Exec(t, f.raw, `INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution,present,source,library_id)
			VALUES (?,'show','episode',?,'video/mp4',6,'90p',1,'library','films')`, name, path)
		storetest.Exec(t, f.raw, "INSERT INTO catalogued_file_identities VALUES (?,?,?,?,?,?)",
			append([]any{name, path}, id.args()...)...)
		storetest.Exec(t, f.raw, `INSERT INTO library_probes (path,library_id,device,inode,size,mtime,ok,duration,resolution,probed_at)
			VALUES (?,'films',?,?,?,?,1,6,'90p',?)`, append(append([]any{path}, id.args()...), now)...)
	}
	sidecar := scanWriteFixture(t, root, "one.en.srt")
	storetest.Exec(t, f.raw, "INSERT INTO subtitles VALUES ('parts-sidecar','one',?,'en','English')", sidecar)
	base := "/api/manage/episode-parts"
	status, body := f.send(http.MethodGet, base+"?title=show&episode=episode", ownerToken, "")
	var list partsAdminList
	if status != 200 || json.Unmarshal([]byte(body), &list) != nil || len(list.Candidates) != 2 ||
		list.Candidates[0].Refusal != nil || list.Candidates[1].Refusal != nil || list.Registered != nil {
		t.Fatalf("unexpected candidates: %d %s", status, body)
	}
	status, body = f.send(http.MethodPost, base+"/inspect", ownerToken, `{"titleId":"show","episodeId":"episode","fileIds":["two","one"]}`)
	var inspection struct {
		Duration float64
		Members  []partsMemberFactsDTO
	}
	if status != 200 || json.Unmarshal([]byte(body), &inspection) != nil || inspection.Duration != 12 ||
		len(inspection.Members) != 2 || inspection.Members[0].FileID != "two" || len(inspection.Members[1].Sidecars) != 1 {
		t.Fatalf("unexpected facts: %d %s", status, body)
	}
	request := `{"titleId":"show","episodeId":"episode","fileIds":["two","one"],"audio":[{"members":[1,null]}],"captions":[{"members":[null,{"kind":"sidecar","id":"parts-sidecar"}]}]}`
	status, body = f.send(http.MethodPost, base+"/reviews", ownerToken, request)
	var preview partsAdminReviewDTO
	if status != 200 || json.Unmarshal([]byte(body), &preview) != nil || preview.Duration != 12 || len(preview.Joins) != 1 ||
		preview.Joins[0] != 6 || preview.Audio[0].Members[1] != "Silence" || preview.Captions[0].Members[1] != "Caption file · English" {
		t.Fatalf("unexpected review: %d %s", status, body)
	}
	review := base + "/reviews/" + preview.ID.(string)
	status, body = f.send(http.MethodGet, review, ownerToken, "")
	var pending struct {
		State  string
		Review partsAdminReviewDTO
	}
	if status != 200 || json.Unmarshal([]byte(body), &pending) != nil || pending.State != "pending" || pending.Review.ID != preview.ID {
		t.Fatalf("unexpected pending review: %d %s", status, body)
	}
	confirm := `{"digest":"` + preview.Digest.(string) + `","acknowledged":true}`
	status, body = f.send(http.MethodPost, review+"/confirm", ownerToken, confirm)
	var receipt partsAdminReceipt
	if status != 200 || json.Unmarshal([]byte(body), &receipt) != nil || receipt.Replayed || !receipt.Available ||
		receipt.Count != 2 || receipt.Members[0].FileID != "two" {
		t.Fatalf("unexpected receipt: %d %s", status, body)
	}
	partsID := receipt.PartsID
	status, body = f.send(http.MethodPost, review+"/confirm", ownerToken, confirm)
	if status != 200 || json.Unmarshal([]byte(body), &receipt) != nil || !receipt.Replayed || receipt.PartsID != partsID {
		t.Fatalf("unexpected replay: %d %s", status, body)
	}
	status, body = f.send(http.MethodPost, review+"/cancel", ownerToken, "{}")
	expect(t, status, body, 409, `{"error":"This review was already confirmed."}`)
	scanAssertCount(t, f, "SELECT count(*) FROM files WHERE episode_id='episode'", 2)
	scanAssertCount(t, f, "SELECT count(*) FROM episode_part_members WHERE set_id=?", 2, partsID)
	scanAssertCount(t, f, "SELECT count(*) FROM episode_part_sets", 1)
	scanAssertCount(t, f, "SELECT count(*) FROM media_claims", 0)
}
