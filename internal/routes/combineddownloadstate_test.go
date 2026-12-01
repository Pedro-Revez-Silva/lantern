package routes

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/nodeenv"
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

func TestStandaloneListsReviewableCompletedDownloadFilesWithoutWriting(t *testing.T) {
	f, root := newCombinedReviewFixture(t)
	hash := strings.Repeat("a", 40)
	payload := filepath.Join(root, "pack.mp4")
	if err := os.WriteFile(payload, []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"imported.mp4", "incomplete.mp4"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("fixture"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	var logins atomic.Int32
	download := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v2/auth/login":
			logins.Add(1)
			http.SetCookie(w, &http.Cookie{Name: "SID", Value: randomHex(16)})
			fmt.Fprint(w, "Ok.")
		case "/api/v2/torrents/info":
			fmt.Fprintf(w, `[{"hash":%q,"infohash_v1":%q,"state":"uploading","progress":1,"amount_left":0,"save_path":%q}]`, hash, hash, root)
		case "/api/v2/torrents/files":
			fmt.Fprint(w, `[{"index":0,"name":"pack.mp4","size":7,"progress":1,"priority":1},{"index":1,"name":"incomplete.mp4","size":7,"progress":0.5,"priority":1},{"index":2,"name":"imported.mp4","size":7,"progress":1,"priority":1}]`)
		default:
			t.Errorf("unexpected downloader call %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(download.Close)
	env := f.env
	env.Media.DownloadRoot = root
	env.Media.NativeCacheRoot = filepath.Join(t.TempDir(), "shared-downloader-cache")
	env.Standalone = true
	env.CompletedDownloader = nodeenv.CompletedDownloader{QBURL: download.URL}
	router, _, err := api.NewRouter(t.Context(), f.kernel, All(env), api.Selection{Groups: []string{AcquisitionGroup, CombinedReviewGroup, LibraryScanGroup, "vod"}})
	if err != nil {
		t.Fatal(err)
	}
	seedTVGuide(t, f,
		"INSERT INTO titles (id,name,kind,age_rating) VALUES ('pack','Pack','series',12)",
		"INSERT INTO acquisition_policies (title_id,original_language) VALUES ('pack','en')",
		"INSERT INTO files (id,title_id,path,mime) VALUES ('file','pack','/imported','video/mp4')",
	)
	policy, err := jsjson.Marshal(downloadJobPolicy{"auto", "original", "en", 0, nil, []string{"Original audio required: EN."}, "", digestText("[]")})
	if err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, f.raw, "INSERT INTO download_jobs (id,title_id,info_hash,release_title,indexer_id,indexer_name,policy,state,selected_by) VALUES ('job','pack',?,'Release',1,'Fixture',?,'validating','owner')", hash, `{"signature":"`+digestText(string(policy))+`"}`)
	storetest.Exec(t, f.raw, "INSERT INTO acquisition_torrent_identities (job_id,title_id,v1,complete,confirmed) VALUES ('job','pack',?,1,1)", hash)
	storetest.Exec(t, f.raw, "INSERT INTO download_files VALUES ('job',2,'file','fixture','owner')")
	path := "/api/manage/combined-downloads/titles/pack/jobs"
	metadataCall(t, router, http.MethodGet, path, memberToken, "", 403)
	result := metadataCall(t, router, http.MethodGet, path, ownerToken, "", 200)
	encoded, err := jsjson.Marshal(result)
	if err != nil || string(encoded) != `[{"id":"job","name":"Release","files":[{"index":0,"name":"pack.mp4","size":7}]}]` {
		t.Fatalf("completed downloads %s (%v)", encoded, err)
	}
	scanAssertCount(t, f, "SELECT COUNT(*) FROM acquisition_downloader_bindings", 0)
	scanAssertCount(t, f, "SELECT COUNT(*) FROM combined_download_staging", 0)
	metadataCall(t, router, http.MethodGet, "/api/downloads/job", ownerToken, "", 200)
	if got := logins.Load(); got != 1 {
		t.Fatalf("the acquisition and combined review routes opened %d downloader sessions", got)
	}
}
