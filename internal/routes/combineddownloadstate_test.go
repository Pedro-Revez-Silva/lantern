package routes

import (
	"net/http"
	"strings"
	"testing"

	"lantern/internal/store/storetest"
)

func TestCombinedDownloadReviewStateAndCancellationAreActorBound(t *testing.T) {
	f, root := newCombinedReviewFixture(t)
	pending, expired, foreign := strings.Repeat("a", 32), strings.Repeat("b", 32), strings.Repeat("c", 32)
	for _, record := range []struct {
		id, profile string
		expires     int64
	}{
		{pending, "owner", now - 1000},
		{expired, "owner", now - downloadExpiredGraceMS},
		{foreign, "member", now},
	} {
		storetest.Exec(t, f.raw, `INSERT INTO combined_download_staging
			(id,kind,profile_id,account_id,job_id,file_index,path,device,inode,size,mtime,proof,proof_digest,created_at,expires_at)
			VALUES (?,'preview',?,'home','job',0,?,'1','2','3','4','{}','proof',?,?)`,
			record.id, record.profile, root+"/source.mkv", now-combinedReviewMS, record.expires)
	}
	base := "/api/manage/combined-downloads/reviews/"
	for id, state := range map[string]string{pending: "pending", expired: "expired", foreign: "absent"} {
		status, body := f.send(http.MethodGet, base+id, ownerToken, "")
		expect(t, status, body, 200, `{"id":"`+id+`","state":"`+state+`","receipt":null}`)
	}
	status, body := f.send(http.MethodGet, base+pending+"?file=1", ownerToken, "")
	expect(t, status, body, 400, `{"error":"Combined download review routes take no query parameters."}`)
	status, body = f.send(http.MethodPost, base+pending+"/cancel", ownerToken, "{}")
	expect(t, status, body, 200, `{"ok":true}`)
	status, body = f.send(http.MethodGet, base+pending, ownerToken, "")
	expect(t, status, body, 200, `{"id":"`+pending+`","state":"absent","receipt":null}`)
	scanAssertCount(t, f, "SELECT COUNT(*) FROM combined_download_staging", 2)
}
