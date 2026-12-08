package routes

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
)

func newScanFixture(t *testing.T, budget string, withEmpty bool) (*fixture, string, *libraryScanner) {
	t.Helper()
	base := t.TempDir()
	root := filepath.Join(base, "films")
	if err := os.Mkdir(root, 0o700); err != nil {
		t.Fatal(err)
	}
	libraries := fmt.Sprintf(`[{"id":"films","name":"Films","path":%q,"kind":"mixed"}]`, root)
	if withEmpty {
		libraries = strings.TrimSuffix(libraries, "]") + fmt.Sprintf(`,{"id":"offline","name":"Offline","path":%q}]`, filepath.Join(base, "offline"))
	}
	env := nodeenv.Options{
		FileRecordOwner: "lanternd", LibraryScanMaxFiles: budget,
		Media: media.Options{Libraries: libraries, PlaybackCacheRoot: base + "/playback", LiveCacheRoot: base + "/live"},
	}
	f := newFixtureWith(t, env)
	ddl, err := os.ReadFile("testdata/library-scan-bindings.sql")
	if err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, f.raw, string(ddl))
	scanner := &libraryScanner{media: env.Media, budget: budget}
	routes := libraryScanRoutes(env, nil)
	start := routes[0].Start
	routes[0].Start = func(k *api.Kernel) string {
		if reason := start(k); reason != "" {
			return reason
		}
		return scanner.start(k)
	}
	routes[0].Handle = scanner.handle
	r, disabled, err := api.NewRouter(t.Context(), f.kernel, routes, api.Selection{Groups: []string{LibraryScanGroup}})
	if err != nil || len(disabled) != 0 || !slices.Contains(r.Enabled(), LibraryScanGroup) {
		t.Fatal(err, disabled)
	}
	f.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		if handler, ok := r.Claim(request); ok {
			handler.ServeHTTP(w, request)
			return
		}
		w.WriteHeader(http.StatusTeapot)
	}))
	t.Cleanup(f.server.Close)
	return f, root, scanner
}

func scanWriteFixture(t *testing.T, root, name string) string {
	t.Helper()
	path := filepath.Join(root, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("fixture"), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func scanPost(t *testing.T, f *fixture, input string, status int) string {
	t.Helper()
	return numberingPost(t, f, "/api/library/scan", input, status)
}

func scanGetResult(t *testing.T, body string) scanResult {
	t.Helper()
	var result scanResult
	if err := json.Unmarshal([]byte(body), &result); err != nil {
		t.Fatal(err)
	}
	return result
}

func scanAssertCount(t *testing.T, f *fixture, query string, count int, args ...any) {
	t.Helper()
	var actual int
	if err := f.raw.QueryRow(query, args...).Scan(&actual); err != nil || actual != count {
		t.Fatalf("%s: got %d, want %d (%v)", query, actual, count, err)
	}
}

func TestLibraryScannerWalksAndKeepsPerLibraryAtomicity(t *testing.T) {
	f, root, _ := newScanFixture(t, "", true)
	title := scanWriteFixture(t, root, "Élan._🌈 (2025).mkv")
	scanWriteFixture(t, root, "Élan._🌈 (2025).eng.srt")
	scanWriteFixture(t, root, "Élan._🌈 (2025).subtitler.pt-PT.pt.srt")
	scanWriteFixture(t, root, "Élan._🌈 (2025).pt-BR.srt")
	scanWriteFixture(t, root, "Show!/Show! - S03E17 - Part 2.mp4")
	scanWriteFixture(t, root, "Show!/Show! - S03E17-E18.mp4")
	scanWriteFixture(t, root, ".hidden/Other.mp4")
	deep := strings.Repeat("nested/", 13) + "Too deep.mp4"
	scanWriteFixture(t, root, deep)
	if err := os.Symlink(title, filepath.Join(root, "Fake.mp4")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Dir(root), filepath.Join(root, "loop")); err != nil {
		t.Fatal(err)
	}
	raw := scanPost(t, f, "{}", 503)
	if !strings.Contains(raw, "The other libraries were scanned.") {
		t.Fatal(raw)
	}
	scanAssertCount(t, f, "SELECT count(*) FROM files WHERE present=1", 2)
	scanAssertCount(t, f, "SELECT count(*) FROM subtitles", 2)
	scanAssertCount(t, f, "SELECT count(*) FROM episodes WHERE season=3 AND number=17", 1)
	scanAssertCount(t, f, "SELECT count(*) FROM catalogued_file_identities", 2)
	scanAssertCount(t, f, "SELECT count(*) FROM library_sources WHERE state='offline'", 1)
	scanAssertCount(t, f, "SELECT count(*) FROM media_claims", 0)
	if status, body := f.send("GET", "/api/library/status", ownerToken, ""); status != 200 || !strings.Contains(body, `"skipped":1`) || strings.Contains(body, root) {
		t.Fatal(status, body)
	}
	if status, _ := f.send("POST", "/api/library/scan", memberToken, "{}"); status != 403 {
		t.Fatal(status)
	}
	scanPost(t, f, `{"library":"unknown"}`, 404)
	scanPost(t, f, `{"library":"films","limit":500}`, 400)
	if err := os.Remove(title); err != nil {
		t.Fatal(err)
	}
	repeat := scanGetResult(t, scanPost(t, f, `{"library":"films"}`, 200))
	if repeat.Files != 1 || repeat.Libraries[0].Missing != 1 || repeat.Libraries[0].Skipped != 1 {
		t.Fatalf("repeat: %+v", repeat)
	}
	invalid := scanWriteFixture(t, root, "malformed\xffname.mp4")
	scanPost(t, f, `{"library":"films"}`, 404)
	scanAssertCount(t, f, "SELECT count(*) FROM files WHERE present=1", 1)
	scanAssertCount(t, f, "SELECT count(*) FROM library_sources WHERE id='films' AND state='failed' AND discovered=1", 1)
	if err := os.Remove(invalid); err != nil {
		t.Fatal(err)
	}
}

func TestLibraryScannerLargeWalkStopsBeforeAnyFileWrite(t *testing.T) {
	f, root, _ := newScanFixture(t, "5000", false)
	for n := range 5001 {
		scanWriteFixture(t, root, fmt.Sprintf("season-%d/Film %d.MP4", n/100, n))
	}
	reply := scanPost(t, f, "{}", 400)
	if !strings.Contains(reply, "has more than 5000 video files") {
		t.Fatal(reply)
	}
	for _, table := range []string{"titles", "episodes", "files", "subtitles", "library_probes", "catalogued_file_identities", "media_claims"} {
		scanAssertCount(t, f, "SELECT count(*) FROM "+table, 0)
	}
}

func TestLibraryScannerReusesProbesAndCarriesReviewedBinding(t *testing.T) {
	f, root, _ := newScanFixture(t, "", false)
	path := scanWriteFixture(t, root, "before/Numbering show - 07.mkv")
	seedNumbering(f)
	storetest.Exec(t, f.raw, `INSERT INTO episode_coordinate_aliases
		(source_id,scheme,coordinate,episode_id,evidence,change_id,actor_id,updated_at)
		VALUES ('numbering-source','absolute','7','numbering-episode','Verified alias','review','owner',1)`)
	result := scanGetResult(t, scanPost(t, f, "{}", 200))
	if result.Files != 1 || result.Libraries[0].Probed != 1 {
		t.Fatalf("first: %+v", result)
	}
	oldID := "file-" + digestText(path)[:24]
	scanAssertCount(t, f, "SELECT count(*) FROM file_episode_coordinates WHERE file_id=? AND episode_id='numbering-episode'", 1, oldID)
	storetest.Exec(t, f.raw, "UPDATE library_probes SET ok=1,duration=45,resolution='720p' WHERE path=?", path)
	storetest.Exec(t, f.raw, `INSERT INTO file_binding_corrections
		(id,file_id,action,revision,base_revision,from_title_id,from_episode_id,to_title_id,to_episode_id,device,inode,size,mtime,origin,library_id,provenance,at)
		SELECT 'correction',f.id,'correct',1,0,f.title_id,f.episode_id,f.title_id,f.episode_id,p.device,p.inode,p.size,p.mtime,'library','films','{}',1
		FROM files f JOIN library_probes p ON p.path=f.path WHERE f.id=?`, oldID)
	storetest.Exec(t, f.raw, "INSERT INTO file_binding_current VALUES (?,1,'numbering-show','numbering-episode','correction',1)", oldID)
	after := filepath.Join(root, "after", filepath.Base(path))
	if err := os.Mkdir(filepath.Dir(after), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path, after); err != nil {
		t.Fatal(err)
	}
	result = scanGetResult(t, scanPost(t, f, "{}", 200))
	if result.Files != 1 || result.Libraries[0].Reused != 1 || result.Libraries[0].Missing != 1 {
		t.Fatalf("move: %+v", result)
	}
	newID := "file-" + digestText(after)[:24]
	scanAssertCount(t, f, "SELECT count(*) FROM file_binding_corrections WHERE action='carry' AND file_id=? AND carried_from=?", 1, newID, oldID)
	scanAssertCount(t, f, "SELECT count(*) FROM file_episode_coordinates WHERE file_id=? AND episode_id='numbering-episode'", 1, newID)
	scanAssertCount(t, f, "SELECT count(*) FROM files WHERE id=? AND duration=45 AND resolution='720p' AND present=1", 1, newID)
	scanAssertCount(t, f, "SELECT count(*) FROM library_probes", 1)
}

func TestMain(m *testing.M) {
	if os.Args[0] == "ffprobe" {
		source, err := os.Readlink("/proc/self/fd/3")
		if err != nil {
			os.Exit(1)
		}
		if _, err := os.Stat(filepath.Join(filepath.Dir(source), "diagnostic-probe")); err == nil {
			fmt.Print(`{"streams":[]}`)
			fmt.Fprint(os.Stderr, "probe diagnostic")
			os.Exit(0)
		}
		ready := filepath.Join(filepath.Dir(source), "ready")
		if err := os.WriteFile(ready, nil, 0o600); err != nil {
			os.Exit(1)
		}
		resume := filepath.Join(filepath.Dir(source), "resume")
		for {
			if _, err := os.Stat(resume); err == nil {
				break
			}
			time.Sleep(time.Millisecond)
		}
		fmt.Print(`{"format":{"duration":"30"}}`)
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func installTestProbe(t *testing.T) {
	t.Helper()
	root := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	program, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "ffprobe"), program, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", root+":"+os.Getenv("PATH"))
}

func pauseScanProbe(t *testing.T, f *fixture, library string) func() string {
	t.Helper()
	ready, resume := filepath.Join(library, "ready"), filepath.Join(library, "resume")
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	t.Cleanup(cancel)
	t.Cleanup(func() { _ = os.WriteFile(resume, nil, 0o600) })
	done := make(chan string, 1)
	go func() {
		request, _ := http.NewRequestWithContext(ctx, http.MethodPost, f.server.URL+"/api/library/scan", strings.NewReader("{}"))
		request.Header.Set("Cookie", "lantern_device="+ownerToken)
		request.Header.Set("X-Lantern-Request", "1")
		resp, err := http.DefaultClient.Do(request)
		if err != nil {
			done <- err.Error()
			return
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(resp.Body)
		done <- fmt.Sprintf("%d %s", resp.StatusCode, body)
	}()
	ticker := time.NewTicker(5 * time.Millisecond)
	defer ticker.Stop()
	for {
		if _, err := os.Stat(ready); err == nil {
			break
		}
		select {
		case <-ticker.C:
		case result := <-done:
			t.Fatalf("scan finished before probing: %s", result)
		case <-ctx.Done():
			t.Fatal("ffprobe did not open the original descriptor")
		}
	}
	return func() string {
		t.Helper()
		if err := os.WriteFile(resume, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		select {
		case result := <-done:
			return result
		case <-ctx.Done():
			t.Fatal("scan did not finish")
			return ""
		}
	}
}

func TestLibraryScannerRefusesFileChangedDuringProbe(t *testing.T) {
	installTestProbe(t)
	f, library, _ := newScanFixture(t, "", false)
	target := scanWriteFixture(t, library, "Replace.mp4")
	resume := pauseScanProbe(t, f, library)
	replacement := scanWriteFixture(t, library, "replacement")
	if err := os.Rename(replacement, target); err != nil {
		t.Fatal(err)
	}
	if result := resume(); !strings.HasPrefix(result, "409 ") || !strings.Contains(result, messageFileChanged) {
		t.Fatal(result)
	}
	scanAssertCount(t, f, "SELECT count(*) FROM files", 0)
	scanAssertCount(t, f, "SELECT count(*) FROM media_claims", 0)
}

func seedScanPersonalState(t *testing.T, f *fixture, path string) {
	t.Helper()
	storetest.Exec(t, f.raw, "INSERT INTO watchlist SELECT 'owner',title_id FROM files WHERE path=?", path)
	storetest.Exec(t, f.raw, `INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed)
		SELECT 'owner',COALESCE(episode_id,title_id),title_id,30,30,1 FROM files WHERE path=?`, path)
	storetest.Exec(t, f.raw, `INSERT INTO media_version_progress (profile_id,file_id,title_id,item_id,position,duration,completed,progress_order,updated_at)
		SELECT 'owner',id,title_id,COALESCE(episode_id,title_id),12,30,0,1,1 FROM files WHERE path=?`, path)
	storetest.Exec(t, f.raw, `INSERT INTO media_version_labels (file_id,label,edition,note,revision,actor_id,updated_at)
		SELECT id,'Extended cut','extended','Original archive',1,'owner',1 FROM files WHERE path=?`, path)
	storetest.Exec(t, f.raw, `INSERT INTO file_binding_corrections
		(id,file_id,action,revision,base_revision,from_title_id,from_episode_id,to_title_id,to_episode_id,device,inode,size,mtime,origin,library_id,provenance,note,at)
		SELECT 'manual-correction',f.id,'correct',1,0,f.title_id,f.episode_id,f.title_id,f.episode_id,p.device,p.inode,p.size,p.mtime,'library','films','{}','Verified binding',1
		FROM files f JOIN library_probes p ON p.path=f.path WHERE f.path=?`, path)
	storetest.Exec(t, f.raw, `INSERT INTO file_binding_current
		SELECT id,1,title_id,episode_id,'manual-correction',1 FROM files WHERE path=?`, path)
}

func assertScanPersonalState(t *testing.T, f *fixture, path, title string) {
	t.Helper()
	scanAssertCount(t, f, "SELECT count(*) FROM watchlist WHERE profile_id='owner' AND title_id=?", 1, title)
	scanAssertCount(t, f, `SELECT count(*) FROM progress p JOIN files f ON p.item_id=COALESCE(f.episode_id,f.title_id)
		WHERE f.path=? AND p.profile_id='owner' AND p.title_id=? AND p.position=30 AND p.duration=30 AND p.completed=1`, 1, path, title)
	scanAssertCount(t, f, `SELECT count(*) FROM media_version_progress p JOIN files f ON p.file_id=f.id
		WHERE f.path=? AND p.profile_id='owner' AND p.title_id=? AND p.item_id=COALESCE(f.episode_id,f.title_id) AND p.position=12 AND p.duration=30 AND p.completed=0`, 1, path, title)
	scanAssertCount(t, f, `SELECT count(*) FROM media_version_labels l JOIN files f ON l.file_id=f.id
		WHERE f.path=? AND l.label='Extended cut' AND l.note='Original archive' AND l.edition='extended' AND l.revision=1`, 1, path)
	scanAssertCount(t, f, `SELECT count(*) FROM file_binding_current b JOIN files f ON b.file_id=f.id
		JOIN file_binding_corrections c ON c.id=b.correction_id
		WHERE f.path=? AND f.title_id=? AND b.title_id=f.title_id AND b.episode_id IS f.episode_id
		AND b.revision=1 AND c.note='Verified binding'`, 1, path, title)
}

func scanFileTitle(t *testing.T, f *fixture, path string) string {
	t.Helper()
	var title string
	if err := f.raw.QueryRow("SELECT title_id FROM files WHERE path=?", path).Scan(&title); err != nil {
		t.Fatal(err)
	}
	return title
}

func TestLibraryScannerRefusesPublicationAfterConsolidation(t *testing.T) {
	installTestProbe(t)
	f, library, _ := newScanFixture(t, "", false)
	storetest.Exec(t, f.raw, "UPDATE accounts SET age_limit=NULL WHERE id='home'")
	original := scanWriteFixture(t, library, "Pioneers - S01E01.mp4")
	scanWriteFixture(t, library, "resume")
	scanPost(t, f, "{}", 200)
	absorbed := scanFileTitle(t, f, original)
	seedScanPersonalState(t, f, original)
	storetest.Exec(t, f.raw, "INSERT INTO titles (id,name,kind) VALUES ('survivor','Surviving series','series')")
	for _, path := range []string{original, filepath.Join(library, "ready"), filepath.Join(library, "resume")} {
		if err := os.Remove(path); err != nil {
			t.Fatal(err)
		}
	}
	newEpisode := scanWriteFixture(t, library, "Pioneers - S01E02.mp4")
	resume := pauseScanProbe(t, f, library)
	const endpoint = "/api/manage/title-consolidations"
	input := fmt.Sprintf(`{"survivorId":"survivor","absorbedIds":[%q]}`, absorbed)
	var plan consolidationPlan
	if err := json.Unmarshal([]byte(numberingPost(t, f, endpoint+"/preview", input, 200)), &plan); err != nil || !plan.CanConfirm {
		t.Fatal(plan, err)
	}
	numberingPost(t, f, endpoint, strings.TrimSuffix(input, "}")+fmt.Sprintf(`,"digest":%q,"acknowledge":true}`, plan.Digest), 200)
	if result := resume(); !strings.HasPrefix(result, "409 ") || !strings.Contains(result, "consolidated during the scan") {
		t.Fatal(result)
	}
	scanAssertCount(t, f, "SELECT count(*) FROM files WHERE path=?", 0, newEpisode)
	scanAssertCount(t, f, "SELECT count(*) FROM files WHERE path=? AND present=1", 1, original)
	assertScanPersonalState(t, f, original, "survivor")
	scanPost(t, f, "{}", 200)
	scanAssertCount(t, f, `SELECT count(*) FROM files f JOIN episodes e ON e.id=f.episode_id
		WHERE f.path=? AND f.title_id='survivor' AND e.title_id=f.title_id AND e.season=1 AND e.number=2`, 1, newEpisode)
	scanAssertCount(t, f, "SELECT count(*) FROM episodes WHERE title_id=?", 0, absorbed)
	scanAssertCount(t, f, "SELECT count(*) FROM files WHERE path=? AND present=0", 1, original)
	assertScanPersonalState(t, f, original, "survivor")
}

func TestLibraryScannerRetainsLabelledSidecarsForEveryMatchingVideo(t *testing.T) {
	installTestProbe(t)
	f, library, _ := newScanFixture(t, "", false)
	film := scanWriteFixture(t, library, "Film.mp4")
	commentary := scanWriteFixture(t, library, "Film.commentary.mp4")
	english := scanWriteFixture(t, library, "Film.commentary.en.mp4")
	scanWriteFixture(t, library, "resume")
	scanPost(t, f, "{}", 200)
	title := scanFileTitle(t, f, film)
	seedScanPersonalState(t, f, film)

	caption := scanWriteFixture(t, library, "Film.commentary.en.srt")
	scanWriteFixture(t, library, "film.commentary.eng.srt")
	scanWriteFixture(t, library, "Film.commentary.pt-BR.srt")
	videos := []string{film, commentary, english}
	for _, path := range videos {
		fileID := "file-" + digestText(path)[:24]
		storetest.Exec(t, f.raw, "INSERT INTO subtitles VALUES (?,?,?,?,?)",
			digestText(fileID + ":" + caption)[:32], fileID, caption, "en", "English")
	}

	for range 2 {
		result := scanGetResult(t, scanPost(t, f, "{}", 200))
		if result.Files != 3 || result.Libraries[0].Reused != 3 || result.Libraries[0].Missing != 0 {
			t.Fatal(result)
		}
		scanAssertCount(t, f, "SELECT count(*) FROM subtitles", len(videos))
		for _, path := range videos {
			fileID := "file-" + digestText(path)[:24]
			scanAssertCount(t, f, `SELECT count(*) FROM subtitles WHERE id=? AND file_id=? AND path=? AND language='en' AND label='English'`,
				1, digestText(fileID + ":" + caption)[:32], fileID, caption)
		}
		assertScanPersonalState(t, f, film, title)
	}
}

func TestLibraryScannerFindsCaptionRenamedDuringProbe(t *testing.T) {
	installTestProbe(t)
	f, library, _ := newScanFixture(t, "", false)
	film := scanWriteFixture(t, library, "Film with captions.mp4")
	caption := scanWriteFixture(t, library, "Film with captions.en.srt")
	scanWriteFixture(t, library, "resume")
	scanPost(t, f, "{}", 200)
	title := scanFileTitle(t, f, film)
	seedScanPersonalState(t, f, film)
	scanAssertCount(t, f, "SELECT count(*) FROM subtitles WHERE path=?", 1, caption)
	storetest.Exec(t, f.raw, "UPDATE library_probes SET ok=0 WHERE path=?", film)
	for _, name := range []string{"ready", "resume"} {
		if err := os.Remove(filepath.Join(library, name)); err != nil {
			t.Fatal(err)
		}
	}

	resume := pauseScanProbe(t, f, library)
	renamed := filepath.Join(library, "Film with captions.eng.srt")
	if err := os.Rename(caption, renamed); err != nil {
		t.Fatal(err)
	}
	if result := resume(); !strings.HasPrefix(result, "200 ") {
		t.Fatal(result)
	}
	scanAssertCount(t, f, "SELECT count(*) FROM subtitles WHERE path=?", 0, caption)
	scanAssertCount(t, f, "SELECT count(*) FROM subtitles WHERE path=? AND language='en' AND label='English'", 1, renamed)
	assertScanPersonalState(t, f, film, title)
	scanPost(t, f, "{}", 200)
	scanAssertCount(t, f, "SELECT count(*) FROM subtitles WHERE path=? AND language='en' AND label='English'", 1, renamed)
	assertScanPersonalState(t, f, film, title)
}

func TestLibraryScannerPublishesCaptionsWhenDirectoryEntriesDecodeToTheSamePath(t *testing.T) {
	f, library, _ := newScanFixture(t, "", false)
	path := scanWriteFixture(t, library, "Film �.mp4")
	scanWriteFixture(t, library, "Film \xff.mp4")
	caption := scanWriteFixture(t, library, "Film �.en.srt")
	info, err := statPath(path)
	if err != nil {
		t.Fatal(err)
	}
	args := append([]any{path}, scanIdentityOf(info).args()...)
	storetest.Exec(t, f.raw, "INSERT INTO library_probes VALUES (?,'films',?,?,?,?,1,90,NULL,?)", append(args, now)...)

	result := scanGetResult(t, scanPost(t, f, "{}", http.StatusOK))
	if result.Files != 2 || result.Titles != 1 {
		t.Fatalf("scan result: %+v", result)
	}
	scanAssertCount(t, f, "SELECT count(*) FROM files WHERE present=1 AND path=?", 1, path)
	scanAssertCount(t, f, `SELECT count(*) FROM subtitles s JOIN files f ON f.id=s.file_id
		WHERE f.path=? AND s.path=? AND s.language='en'`, 1, path, caption)
}

func TestLibraryScannerRefusesCaptionRemovedBeforePublication(t *testing.T) {
	installTestProbe(t)
	f, library, scanner := newScanFixture(t, "", false)
	film := scanWriteFixture(t, library, "Film.mp4")
	caption := scanWriteFixture(t, library, "Film.en.srt")
	scanWriteFixture(t, library, "resume")
	scanPost(t, f, "{}", 200)
	title := scanFileTitle(t, f, film)
	seedScanPersonalState(t, f, film)
	newCaption := scanWriteFixture(t, library, "Film.pt-PT.srt")

	ctx := t.Context()
	removed := false
	access := scanAccess{
		ctx: ctx, kernel: f.kernel,
		read: func(work func(recordingQueries) error) error {
			return f.kernel.BackgroundRead(ctx, func(b *api.Background) error { return work(b) })
		},
		write: func(work func(scanWriter) error) error {
			if !removed {
				if err := os.Remove(newCaption); err != nil {
					return err
				}
				removed = true
			}
			return f.kernel.BackgroundWrite(ctx, func(b *api.Background) error { return work(b) })
		},
		claim: func(ctx context.Context, resources []api.ClaimResource) (*api.Claim, error) {
			return f.kernel.AcquireIOClaim(ctx, "scan", resources)
		},
	}
	root := scanRoot{Library: scanner.media.Resolve().Libraries[0]}
	_, err := scanner.scan(ctx, access, root, map[string]bool{"films": true}, scanDefaultFiles)
	var failure *scanFailure
	if !errors.As(err, &failure) || failure.status != 409 || !strings.Contains(failure.message, "caption changed") {
		t.Fatalf("scan published a vanished caption: %v", err)
	}
	scanAssertCount(t, f, "SELECT count(*) FROM subtitles", 1)
	scanAssertCount(t, f, "SELECT count(*) FROM subtitles WHERE path=?", 1, caption)
	assertScanPersonalState(t, f, film, title)
}

func TestLibraryScannerUsesNameOrderForTitleDuration(t *testing.T) {
	f, library, _ := newScanFixture(t, "", false)
	extended := scanWriteFixture(t, library, "Z/Two editions (2020) extended.mp4")
	theatrical := scanWriteFixture(t, library, "A/Two editions (2020) theatrical.mp4")
	for _, file := range []struct {
		path     string
		duration int
	}{{extended, 110}, {theatrical, 90}} {
		info, err := statPath(file.path)
		if err != nil {
			t.Fatal(err)
		}
		args := append([]any{file.path}, scanIdentityOf(info).args()...)
		storetest.Exec(t, f.raw, "INSERT INTO library_probes VALUES (?,'films',?,?,?,?,1,?,NULL,?)",
			append(args, file.duration, now)...)
	}
	scanPost(t, f, "{}", 200)
	scanAssertCount(t, f, "SELECT count(*) FROM titles WHERE name='Two editions' AND year=2020 AND duration=90", 1)
	scanAssertCount(t, f, "SELECT count(*) FROM files WHERE path=? AND duration=110", 1, extended)
	scanAssertCount(t, f, "SELECT count(*) FROM files WHERE path=? AND duration=90", 1, theatrical)
	title := scanFileTitle(t, f, theatrical)
	seedScanPersonalState(t, f, theatrical)

	snapshot := func() map[string][]media.Row {
		t.Helper()
		tables := map[string][]media.Row{}
		err := f.kernel.BackgroundRead(t.Context(), func(q *api.Background) error {
			for table, order := range map[string]string{
				"titles": "id", "episodes": "id", "files": "id", "subtitles": "id", "library_probes": "path",
				"library_sources": "id", "catalogued_file_identities": "file_id", "settings": "key",
				"file_episode_sources": "file_id,source_id,source_revision", "file_episode_coordinates": "file_id",
				"progress": "profile_id,item_id", "media_version_progress": "profile_id,file_id", "watchlist": "profile_id,title_id",
				"file_binding_current": "file_id", "file_binding_corrections": "id", "media_version_labels": "file_id",
			} {
				rows, err := scanRows(q, "SELECT * FROM "+table+" ORDER BY "+order)
				if err != nil {
					return err
				}
				tables[table] = rows
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
		return tables
	}
	before := snapshot()
	scanPost(t, f, "{}", 200)
	for table, rows := range snapshot() {
		if !reflect.DeepEqual(before[table], rows) {
			t.Errorf("unchanged rescan changed %s: before %v, after %v", table, before[table], rows)
		}
	}
	assertScanPersonalState(t, f, theatrical, title)
}

func TestLibraryScannerUsesNodeJobLeaseAndSchedule(t *testing.T) {
	f, root, scanner := newScanFixture(t, "", false)
	scanWriteFixture(t, root, "Film.mp4")
	storetest.Exec(t, f.raw, "INSERT INTO settings VALUES ('automation',?)", `{"library":true,"libraryMinutes":42,"actorId":"owner","revision":"r12"}`)
	storetest.Exec(t, f.raw, `INSERT INTO background_jobs (id,kind,target,state,signature,owner,lease_until) VALUES ('scan','library','default','running','r12','worker',?)`, now+100000)
	if _, err := scanner.runJob(t.Context(), f.kernel, "scan", "wrong", "r12"); err == nil {
		t.Fatal("accepted the wrong lease owner")
	}
	scanAssertCount(t, f, "SELECT count(*) FROM files", 0)
	outcome, err := scanner.runJob(t.Context(), f.kernel, "scan", "worker", "r12")
	if err != nil || outcome != (libraryJobOutcome{"waiting", libraryJobSuccess, 42 * 60000}) {
		t.Fatal(outcome, err)
	}
	scanAssertCount(t, f, "SELECT count(*) FROM files WHERE present=1", 1)
	scanAssertCount(t, f, "SELECT count(*) FROM background_jobs WHERE state='running' AND owner='worker'", 1)
	job := libraryJob{id: "scan", owner: "worker", revision: "r12"}
	for _, tt := range []struct {
		raw     string
		minutes float64
	}{{"41.5", 41.5}, {"42", 42}, {"42.5", 42.5}, {`"42.5"`, 42.5}, {"[[42]]", 42}} {
		storetest.Exec(t, f.raw, "UPDATE settings SET value=json_set(value,'$.libraryMinutes',json(?)) WHERE key='automation'", tt.raw)
		if err := f.kernel.BackgroundRead(t.Context(), func(b *api.Background) error {
			got, err := job.check(b, b.Now())
			if err == nil && got != tt.minutes*60000 {
				t.Errorf("libraryMinutes %s: delay %v, want %v", tt.raw, got, tt.minutes*60000)
			}
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}
}

func TestLibraryScannerValidatesBudgets(t *testing.T) {
	for _, raw := range []string{"0", "50001", "+5", "1.0", "1e2", "0003"} {
		_, err := scanBudget(raw)
		var failure *api.Error
		if !errors.As(err, &failure) || failure.Status != 409 || failure.Message != scanBudgetError {
			t.Fatal(raw, err)
		}
	}
	for raw, want := range map[string]int{"": 500, " \t": 500, " 50000 ": 50000, "1": 1} {
		if got, err := scanBudget(raw); err != nil || got != want {
			t.Fatal(raw, got, err)
		}
	}
}

func TestLibraryProbeReadsContainerDurationAndHeight(t *testing.T) {
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("ffmpeg is required to make the scanner fixture")
	}
	f, root, _ := newScanFixture(t, "", false)
	path := filepath.Join(root, "Real video.mov")
	cmd := exec.CommandContext(t.Context(), ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=black:s=320x180:r=5", "-t", "1", "-c:v", "mpeg4", path)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, output)
	}
	first := scanGetResult(t, scanPost(t, f, "{}", 200))
	if first.Libraries[0].Unprobed != 0 || first.Libraries[0].Probed != 1 {
		t.Fatalf("first scan: %+v", first)
	}
	scanAssertCount(t, f, "SELECT count(*) FROM files WHERE duration=1 AND resolution='180p'", 1)
	second := scanGetResult(t, scanPost(t, f, "{}", 200))
	if second.Libraries[0].Reused != 1 || second.Libraries[0].Probed != 0 {
		t.Fatalf("second scan: %+v", second)
	}
}

func TestLibraryScannerRecognizesUnicode17EpisodeSuffixes(t *testing.T) {
	for _, name := range []string{"Show S01E01 - 𑯱", "Show S01E01 E 𑯱"} {
		if got := scanNameNumber(name, false); got != nil {
			t.Fatalf("%q was not deferred as a second episode: %+v", name, got)
		}
	}
	for _, name := range []string{"Show S01E01 - 𑯀 2", "Show S01E01 – 𑎀 2"} {
		if got := scanNameNumber(name, false); got == nil {
			t.Fatalf("%q lost its single episode before a titled suffix", name)
		}
	}
}
