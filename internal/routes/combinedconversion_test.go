package routes

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"lantern/internal/store/storetest"
)

func TestCombinedConversionRollsBackBindingAndReplaysOnlyOneAudit(t *testing.T) {
	f, root := newCombinedReviewFixture(t)
	path := filepath.Join(root, "conversion.mp4")
	realMovie(t, path)
	stat, err := statPath(path)
	if err != nil {
		t.Fatal(err)
	}
	physical := scanIdentityOf(stat)
	storetest.Exec(t, f.raw, "INSERT INTO titles(id,name,kind,age_rating) VALUES ('from','Former','series',12),('to','Destination','series',12)")
	storetest.Exec(t, f.raw, "INSERT INTO episodes VALUES ('old','from',1,1,'Old'),('one','to',2,4,'First'),('two','to',2,5,'Second')")
	storetest.Exec(t, f.raw, `INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution,present,source,library_id)
		VALUES ('file','from','old',?,'video/mp4',6,'90p',1,'library','films')`, path)
	storetest.Exec(t, f.raw, "INSERT INTO catalogued_file_identities VALUES ('file',?,?,?,?,?)", append([]any{path}, physical.args()...)...)
	storetest.Exec(t, f.raw, `INSERT INTO library_probes
		(path,library_id,device,inode,size,mtime,ok,duration,resolution,probed_at)
		VALUES (?,'films',?,?,?,?,1,6,'90p',?)`, append(append([]any{path}, physical.args()...), now)...)

	base := "/api/manage/combined-episodes/"
	status, body := f.send(http.MethodGet, base+"libraries", ownerToken, "")
	var libraries struct{ Libraries []combinedLibraryDTO }
	if status != 200 || json.Unmarshal([]byte(body), &libraries) != nil || len(libraries.Libraries) != 1 {
		t.Fatalf("failed to browse libraries: %d %s", status, body)
	}
	status, body = f.send(http.MethodGet, base+"directories/"+libraries.Libraries[0].Root, ownerToken, "")
	var directory struct{ Entries []combinedDirectoryVideo }
	if status != 200 || json.Unmarshal([]byte(body), &directory) != nil || len(directory.Entries) != 1 ||
		directory.Entries[0].ConversionToken == nil {
		t.Fatalf("failed to browse directory: %d %s", status, body)
	}
	candidate := *directory.Entries[0].ConversionToken
	status, body = f.send(http.MethodGet, base+"conversions/"+candidate, ownerToken, "")
	var facts conversionCandidateFacts
	if status != 200 || json.Unmarshal([]byte(body), &facts) != nil || facts.Binding.EpisodeID != "old" ||
		facts.Frames != 144 || !facts.Retained.Scanned || facts.Retained.Observations != 1 {
		t.Fatalf("failed to inspect conversion: %d %s", status, body)
	}
	status, body = f.send(http.MethodPost, base+"conversions", ownerToken, `{"candidateId":"`+candidate+`","titleId":"to","ranges":[{"episodeId":"one","start":0.5,"end":2},{"episodeId":"two","start":3,"end":5.5}]}`)
	var preview conversionPreviewDTO
	if status != 201 || json.Unmarshal([]byte(body), &preview) != nil || preview.Conversion.Before.EpisodeID != "old" || preview.Conversion.FormerChosen {
		t.Fatalf("failed to review conversion: %d %s", status, body)
	}
	confirm := base + "conversions/" + preview.ID.(string) + "/confirm"
	digest := `{"digest":"` + preview.Digest.(string) + `","acknowledge":true}`
	storetest.Exec(t, f.raw, `CREATE TRIGGER injected_failure BEFORE INSERT ON combined_episode_conversions
		BEGIN SELECT RAISE(ABORT,'injected failure'); END`)
	status, body = f.send(http.MethodPost, confirm, ownerToken, digest)
	expect(t, status, body, 500, `{"error":"Lantern could not complete this request."}`)
	scanAssertCount(t, f, "SELECT count(*) FROM files WHERE id='file' AND episode_id='old'", 1)
	scanAssertCount(t, f, "SELECT count(*) FROM combined_episode_sets", 0)
	scanAssertCount(t, f, "SELECT count(*) FROM episode_file_segments", 0)
	storetest.Exec(t, f.raw, "DROP TRIGGER injected_failure")
	status, body = f.send(http.MethodPost, confirm, ownerToken, digest)
	var receipt struct {
		combinedReceipt
		ConversionID string                `json:"conversionId"`
		Before       combinedFormerBinding `json:"before"`
	}
	if status != 200 || json.Unmarshal([]byte(body), &receipt) != nil || receipt.Replayed || !receipt.Available ||
		receipt.Before.TitleName != "Former" || !bindingPreviewID.MatchString(receipt.ConversionID) {
		t.Fatalf("failed to confirm conversion: %d %s", status, body)
	}
	id := receipt.ConversionID
	status, body = f.send(http.MethodPost, confirm, ownerToken, digest)
	if status != 200 || json.Unmarshal([]byte(body), &receipt) != nil || !receipt.Replayed || receipt.ConversionID != id {
		t.Fatalf("failed to replay conversion: %d %s", status, body)
	}
	scanAssertCount(t, f, "SELECT count(*) FROM files WHERE id='file' AND episode_id IS NULL AND title_id='to'", 1)
	scanAssertCount(t, f, "SELECT count(*) FROM catalogued_file_identities", 1)
	scanAssertCount(t, f, "SELECT count(*) FROM combined_episode_conversions", 1)
	info, err := os.Stat(path)
	if err != nil || info.Size() != stat.Size || info.ModTime().UnixNano() != stat.Mtim.Nano() {
		t.Fatalf("conversion changed the source: %v, %v", info, err)
	}
}
