package routes

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
)

func TestByteRangesAreParsedAsNodesParseRangeParsesThem(t *testing.T) {
	raw, err := os.ReadFile("testdata/node-ranges.json")
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		Node  string
		Cases []struct {
			Header  *string
			Size    int64
			Range   *struct{ Start, End int64 }
			Refused int
		}
	}
	if err := json.Unmarshal(raw, &file); err != nil || file.Node != "v24.22.3" || len(file.Cases) < 200 {
		t.Fatalf("case file: %v %s %d", err, file.Node, len(file.Cases))
	}
	for _, c := range file.Cases {
		var values []string
		if c.Header != nil {
			values = []string{*c.Header}
		}
		got, ok := parseRange(values, c.Size)
		switch {
		case c.Refused != 0:
			if ok {
				t.Errorf("%q of %d: accepted as %+v, Node refuses with %d", values, c.Size, got, c.Refused)
			}
		case c.Range == nil:
			if !ok || got != nil {
				t.Errorf("%q of %d: %+v %v, Node reads the whole file", values, c.Size, got, ok)
			}
		default:
			if !ok || got == nil || got.start != c.Range.Start || got.end != c.Range.End {
				t.Errorf("%q of %d: %+v %v, Node reads %+v", values, c.Size, got, ok, *c.Range)
			}
		}
	}
}

type vodFixture struct {
	*fixture
	movie     []byte
	moviePath string
}

func newVodFixture(t *testing.T) *vodFixture {
	t.Helper()
	root := t.TempDir()
	films := filepath.Join(root, "films")
	if err := os.MkdirAll(films, 0o700); err != nil {
		t.Fatal(err)
	}
	movie := make([]byte, 200_000)
	for i := range movie {
		movie[i] = byte(i * 7)
	}
	moviePath := filepath.Join(films, "movie.mp4")
	if err := os.WriteFile(moviePath, movie, 0o600); err != nil {
		t.Fatal(err)
	}
	f := newFixtureWith(t, nodeenv.Options{Media: media.Options{Libraries: `[{"id":"films","name":"Films","path":"` + films + `","kind":"movies"}]`, PlaybackCacheRoot: filepath.Join(root, "cache", "vod"), LiveCacheRoot: filepath.Join(root, "cache", "live")}})
	storetest.Exec(t, f.raw, "INSERT INTO titles (id, name, age_rating) VALUES ('film', 'Film', 12)")
	storetest.Exec(t, f.raw, "INSERT INTO files (id, title_id, path, mime, library_id) VALUES ('movie', 'film', ?, 'video/mp4', 'films')", moviePath)
	return &vodFixture{fixture: f, movie: movie, moviePath: moviePath}
}

func (f *vodFixture) get(method, path string, header ...string) (*http.Response, []byte) {
	f.t.Helper()
	request, err := http.NewRequest(method, f.server.URL+path, nil)
	if err != nil {
		f.t.Fatal(err)
	}
	request.Header.Set("Cookie", "lantern_device="+ownerToken)
	for i := 0; i+1 < len(header); i += 2 {
		request.Header.Set(header[i], header[i+1])
	}
	response, err := http.DefaultTransport.RoundTrip(request)
	if err != nil {
		f.t.Fatal(err)
	}
	defer response.Body.Close()
	body, _ := io.ReadAll(response.Body)
	return response, body
}

func wantHeaders(t *testing.T, name string, response *http.Response, want map[string]string) {
	t.Helper()
	for header, value := range want {
		if got := strings.Join(response.Header.Values(header), ", "); got != value {
			t.Errorf("%s: %s is %q, want %q", name, header, got, value)
		}
	}
}

func TestARawStreamServesWholeFilesAndRangesWithNodesHeaders(t *testing.T) {
	f := newVodFixture(t)
	response, body := f.get("GET", "/api/stream/movie")
	if response.StatusCode != 200 || !bytes.Equal(body, f.movie) {
		t.Fatalf("whole file: %d, %d bytes", response.StatusCode, len(body))
	}
	wantHeaders(t, "whole file", response, map[string]string{"Content-Type": "video/mp4", "Accept-Ranges": "bytes", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Content-Length": "200000", "Content-Range": ""})
	response, body = f.get("GET", "/api/stream/movie/anything", "Range", "bytes=65530-131080")
	if response.StatusCode != 206 || !bytes.Equal(body, f.movie[65530:131081]) {
		t.Fatalf("range: %d, %d bytes", response.StatusCode, len(body))
	}
	wantHeaders(t, "range", response, map[string]string{"Content-Range": "bytes 65530-131080/200000", "Content-Length": "65551"})
	response, body = f.get("GET", "/api/stream/movie", "Range", "bytes=200000-")
	if response.StatusCode != 416 || len(body) != 0 {
		t.Fatalf("unsatisfiable: %d %q", response.StatusCode, body)
	}
	wantHeaders(t, "unsatisfiable", response, map[string]string{"Content-Range": "bytes */200000", "Accept-Ranges": "bytes", "Content-Type": "", "Cache-Control": "", "Content-Length": ""})
	if len(response.TransferEncoding) != 1 || response.TransferEncoding[0] != "chunked" {
		t.Errorf("unsatisfiable: framing %v, want chunked as Node's empty 416", response.TransferEncoding)
	}
	response, body = f.get("HEAD", "/api/stream/movie", "Range", "bytes=-10")
	if response.StatusCode != 206 || len(body) != 0 {
		t.Fatalf("HEAD: %d %d bytes", response.StatusCode, len(body))
	}
	wantHeaders(t, "HEAD", response, map[string]string{"Content-Range": "bytes 199990-199999/200000", "Content-Length": "10"})
	response, body = f.get("GET", "/api/stream/nothing")
	if response.StatusCode != 404 || string(body) != `{"error":"The media file is unavailable."}` {
		t.Fatalf("unknown file: %d %s", response.StatusCode, body)
	}
	response, headBody := f.get("HEAD", "/api/stream/nothing")
	if response.StatusCode != 404 || len(headBody) != 0 || response.Header.Values("Content-Length") != nil || response.TransferEncoding != nil {
		t.Fatalf("HEAD of an unknown file: %d %q %v %v; Node 24.22.3 behind scripts/serve.mjs sends neither a length nor chunking", response.StatusCode, headBody, response.Header.Values("Content-Length"), response.TransferEncoding)
	}
}

func TestDeliveredRawBytesLeaveAPermanentFenceAndStrictOwnershipRefusesRawReads(t *testing.T) {
	f := newVodFixture(t)
	f.get("HEAD", "/api/stream/movie")
	if n := count(t, f.fixture, "SELECT COUNT(*) FROM media_claims"); n != 0 {
		t.Fatalf("a HEAD left %d claims", n)
	}
	f.get("GET", "/api/stream/movie", "Range", "bytes=0-9")
	var info syscall.Stat_t
	if err := syscall.Stat(f.moviePath, &info); err != nil {
		t.Fatal(err)
	}
	var scope, target, device, inode string
	if err := f.raw.QueryRow("SELECT r.scope,r.target_id,r.device,r.inode FROM media_claims c JOIN media_claim_resources r ON r.claim_id=c.id").Scan(&scope, &target, &device, &inode); err != nil {
		t.Fatalf("no fence after delivered bytes: %v", err)
	}
	if scope != "file" || target != "movie" || device != strconv.FormatUint(uint64(info.Dev), 10) || inode != strconv.FormatUint(info.Ino, 10) {
		t.Fatalf("fence %s %s %s %s", scope, target, device, inode)
	}
	f.get("GET", "/api/stream/movie")
	if n := count(t, f.fixture, "SELECT COUNT(*) FROM media_claims"); n != 1 {
		t.Fatalf("%d claims after a second raw read; the fence is shared", n)
	}
	f.enableLibraryPolicy("draining")
	response, body := f.get("GET", "/api/stream/movie")
	if response.StatusCode != 409 || string(body) != `{"error":"`+messageVodUntrackedRefused+`"}` {
		t.Fatalf("the first raw read after the policy changed: %d %s", response.StatusCode, body)
	}
	f.waitForNoClaims("the cutover never released the fences")
	response, body = f.get("GET", "/api/stream/movie")
	if response.StatusCode != 409 || string(body) != `{"error":"`+messageVodUntrackedRefused+`"}` {
		t.Fatalf("raw read after the cutover: %d %s", response.StatusCode, body)
	}
}

func (f *vodFixture) enableLibraryPolicy(state string) {
	f.t.Helper()
	storetest.Exec(f.t, f.raw, "CREATE TABLE IF NOT EXISTS media_lifecycle_policy (id TEXT PRIMARY KEY, state TEXT NOT NULL, revision INTEGER NOT NULL)")
	storetest.Exec(f.t, f.raw, "INSERT INTO media_lifecycle_policy VALUES ('library',?,1)", state)
}

func (f *vodFixture) waitForNoClaims(failure string) {
	f.t.Helper()
	for deadline := time.Now().Add(5 * time.Second); count(f.t, f.fixture, "SELECT COUNT(*) FROM media_claims") != 0; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			f.t.Fatalf("%s: %d claims", failure, count(f.t, f.fixture, "SELECT COUNT(*) FROM media_claims"))
		}
	}
}

func TestALibraryPolicyActiveBeforeTheFirstReadRefusesEveryRawRead(t *testing.T) {
	for _, state := range []string{"active", "draining"} {
		f := newVodFixture(t)
		f.enableLibraryPolicy(state)
		for _, method := range []string{"GET", "HEAD"} {
			response, body := f.get(method, "/api/stream/movie", "Range", "bytes=0-9")
			if response.StatusCode != 409 {
				t.Fatalf("%s with a %s library policy: %d %s", method, state, response.StatusCode, body)
			}
		}
		if n := count(t, f.fixture, "SELECT COUNT(*) FROM media_claims"); n != 0 {
			t.Fatalf("%d claims after refused raw reads", n)
		}
	}
}

func TestAnInactiveLibraryPolicyOrARecordingOnlyPolicyLeavesRawReadsServed(t *testing.T) {
	f := newVodFixture(t)
	f.enableLibraryPolicy("inactive")
	storetest.Exec(t, f.raw, "CREATE TABLE recording_lifecycle_policy (id TEXT PRIMARY KEY, state TEXT NOT NULL, revision INTEGER NOT NULL)")
	storetest.Exec(t, f.raw, "INSERT INTO recording_lifecycle_policy VALUES ('recordings','active',1)")
	for _, method := range []string{"HEAD", "GET"} {
		if response, body := f.get(method, "/api/stream/movie", "Range", "bytes=0-9"); response.StatusCode != 206 {
			t.Fatalf("%s with only a recording policy active: %d %s", method, response.StatusCode, body)
		}
	}
	if n := count(t, f.fixture, "SELECT COUNT(*) FROM media_claims"); n != 1 {
		t.Fatalf("%d claims; a recording-only policy must leave the raw-read fence in place", n)
	}
}

func TestAPolicyEnabledWhileARawReadStreamsStopsItAtTheNextPull(t *testing.T) {
	f := newVodFixture(t)
	big := make([]byte, 48<<20)
	path := filepath.Join(filepath.Dir(f.moviePath), "big.mp4")
	if err := os.WriteFile(path, big, 0o600); err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, f.raw, "INSERT INTO files (id, title_id, path, mime, library_id) VALUES ('big', 'film', ?, 'video/mp4', 'films')", path)
	request, _ := http.NewRequest("GET", f.server.URL+"/api/stream/big", nil)
	request.Header.Set("Cookie", "lantern_device="+ownerToken)
	response, err := http.DefaultTransport.RoundTrip(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != 200 {
		t.Fatalf("%d", response.StatusCode)
	}
	if _, err := io.ReadFull(response.Body, make([]byte, 64<<10)); err != nil {
		t.Fatal(err)
	}
	f.enableLibraryPolicy("active")
	if response, _ := f.get("HEAD", "/api/stream/movie"); response.StatusCode != 409 {
		t.Fatalf("a read after the policy changed: %d", response.StatusCode)
	}
	rest, _ := io.Copy(io.Discard, response.Body)
	if rest+64<<10 >= int64(len(big)) {
		t.Fatal("the raw read streamed to the end after the policy changed")
	}
	f.waitForNoClaims("the cutover left claims")
}

func TestASubtitleIsServedAsWebVTTAfterItsSourceChecks(t *testing.T) {
	f := newVodFixture(t)
	dir := filepath.Dir(f.moviePath)
	srt := "\uFEFF1\n00:00:01,500 --> 00:00:02,250\nHello\n"
	if err := os.WriteFile(filepath.Join(dir, "movie.en.srt"), []byte(srt), 0o600); err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, f.raw, "INSERT INTO subtitles (id, file_id, path, language, label) VALUES ('sub', 'movie', ?, 'en', 'English')", filepath.Join(dir, "movie.en.srt"))
	response, body := f.get("GET", "/api/subtitles/sub")
	if response.StatusCode != 200 || string(body) != "WEBVTT\n\n1\n00:00:01.500 --> 00:00:02.250\nHello\n" {
		t.Fatalf("%d %q", response.StatusCode, body)
	}
	wantHeaders(t, "subtitle", response, map[string]string{"Content-Type": "text/vtt; charset=utf-8", "Cache-Control": "private, no-store", "Content-Length": strconv.Itoa(len(body))})
	if n := count(t, f.fixture, "SELECT COUNT(*) FROM media_claims"); n != 0 {
		t.Fatalf("%d claims left after a subtitle read", n)
	}
	storetest.Exec(t, f.raw, "CREATE TABLE jellyfin_migration_subtitles (id TEXT PRIMARY KEY)")
	if response, _ := f.get("GET", "/api/subtitles/0123456789abcdef0123456789abcdef"); response.StatusCode != 418 {
		t.Fatalf("a possibly migrated subtitle was not handed to Node: %d", response.StatusCode)
	}
}

func TestConcurrentRawReadsAndTheCutoverLeaveNoClaimsBehind(t *testing.T) {
	f := newVodFixture(t)
	var group sync.WaitGroup
	for i := range 24 {
		group.Go(func() {
			header := []string{"Range", "bytes=" + strconv.Itoa(i*1000) + "-" + strconv.Itoa(i*1000+70000)}
			method := "GET"
			if i%5 == 0 {
				method = "HEAD"
			}
			response, _ := f.get(method, "/api/stream/movie", header...)
			if response.StatusCode != 206 {
				t.Errorf("read %d: %d", i, response.StatusCode)
			}
		})
	}
	group.Wait()
	for deadline := time.Now().Add(5 * time.Second); count(t, f.fixture, "SELECT COUNT(*) FROM media_claims") != 1; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("%d claims after concurrent raw reads; one shared fence is expected", count(t, f.fixture, "SELECT COUNT(*) FROM media_claims"))
		}
	}
	f.enableLibraryPolicy("active")
	for i := range 12 {
		group.Go(func() {
			request, _ := http.NewRequest("GET", f.server.URL+"/api/stream/movie", nil)
			request.Header.Set("Cookie", "lantern_device="+ownerToken)
			request.Header.Set("Range", "bytes=0-"+strconv.Itoa(100000+i))
			response, err := http.DefaultTransport.RoundTrip(request)
			if err != nil {
				return
			}
			_, _ = io.Copy(io.Discard, response.Body)
			response.Body.Close()
			if response.StatusCode != 206 && response.StatusCode != 409 {
				t.Errorf("read during the cutover: %d", response.StatusCode)
			}
		})
	}
	group.Wait()
	deadline := time.Now().Add(5 * time.Second)
	for count(t, f.fixture, "SELECT COUNT(*) FROM media_claims") != 0 {
		if time.Now().After(deadline) {
			t.Fatalf("%d claims survived the cutover", count(t, f.fixture, "SELECT COUNT(*) FROM media_claims"))
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestFileBodyRefusesAnMtimeChangeWithoutTheAndroidCheck(t *testing.T) {
	path := filepath.Join(t.TempDir(), "source")
	if err := os.WriteFile(path, []byte("video bytes"), 0600); err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	info, err := statPath(path)
	if err != nil {
		t.Fatal(err)
	}
	if data, err := (&fileBody{file: file, identity: info, end: info.Size}).next(); err != nil || string(data) != "video bytes" {
		t.Fatalf("stable media read = %q, err=%v", data, err)
	}
	stamp := time.Unix(info.Mtim.Sec+1, 0)
	if err := os.Chtimes(path, stamp, stamp); err != nil {
		t.Fatal(err)
	}
	if data, err := (&fileBody{file: file, identity: info, end: info.Size}).next(); errMessage(err) != messageFileChanged || len(data) != 0 {
		t.Fatalf("changed media read = %q, err=%v", data, err)
	}
}
