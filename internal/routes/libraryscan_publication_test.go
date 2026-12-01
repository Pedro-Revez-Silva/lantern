package routes

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"slices"
	"strconv"
	"sync"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/media"
	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

func TestLibraryScanPublicationLetsPreferencesWritesFinish(t *testing.T) {
	f := newFixture(t)
	loadScanBindings(t, f)
	storetest.Exec(t, f.raw, `INSERT INTO titles (id,name) VALUES ('old-scan-title','Old scan title');
		INSERT INTO files (id,title_id,path,mime,library_id) VALUES ('old-scan-file','old-scan-title','/media/films/old.mp4','video/mp4','films')`)
	files := 2*scanStageBatch + 1
	if os.Getenv("LANTERN_TEST_LARGE_SCAN") == "1" {
		files = 50000
	}
	root := scanRoot{Library: media.Library{ID: "films", Name: "Films", Kind: "movies", Path: "/media/films"}}
	commit := scanCommit{root: root, configured: map[string]bool{"films": true}, outcome: scanOutcome{State: "ready", Files: files}}
	for index := range files {
		id := fmt.Sprintf("film-%05d", index)
		path := root.Path + "/" + id + ".mp4"
		item := &scanItem{
			scanLocated: scanLocated{verified: path, identity: scanIdentity{device: "1", inode: strconv.Itoa(index + 1), size: "1", mtime: "1"}},
			id:          id, title: id, name: id, mime: "video/mp4",
			probe: scanProbe{ok: true, duration: float64(120)},
		}
		commit.items = append(commit.items, item)
	}
	staged, publishing, changed := make(chan struct{}), make(chan struct{}), make(chan struct{})
	continueStaging, finishPublishing := make(chan struct{}), make(chan struct{})
	resumeStaging := sync.OnceFunc(func() { close(continueStaging) })
	resumePublishing := sync.OnceFunc(func() { close(finishPublishing) })
	defer resumeStaging()
	defer resumePublishing()
	previousSnapshot := func() {
		t.Helper()
		scanAssertCount(t, f, "SELECT count(*) FROM files WHERE library_id='films' AND present=1", 1)
		scanAssertCount(t, f, "SELECT count(*) FROM titles WHERE id LIKE 'film-%'", 0)
		scanAssertCount(t, f, "SELECT count(*) FROM library_sources WHERE id='films'", 0)
	}
	notifyChanged := sync.OnceFunc(func() { close(changed) })
	stop := f.store.WatchWrites(func(_ store.Durability, table string) {
		if table == "library_sources" {
			notifyChanged()
			<-finishPublishing
		}
	})
	defer stop()

	done := make(chan error, 1)
	began := time.Now()
	var writes int
	access := scanAccess{kernel: f.kernel, write: func(work func(scanWriter) error) error {
		writes++
		err := f.kernel.BackgroundWrite(t.Context(), func(b *api.Background) error {
			if writes == (files+scanStageBatch-1)/scanStageBatch+1 {
				close(publishing)
			}
			return work(b)
		})
		if writes == 1 && err == nil {
			close(staged)
			<-continueStaging
		}
		return err
	}}
	go func() {
		done <- commit.publish(access, func(scanWriter) error { return nil }, func() error { return nil })
	}()
	await := func(event <-chan struct{}, label string) {
		t.Helper()
		select {
		case <-event:
		case err := <-done:
			t.Fatalf("scan publication finished before %s: %v", label, err)
		case <-time.After(30 * time.Second):
			t.Fatalf("scan publication did not reach %s", label)
		}
	}
	await(staged, "first staged commit")
	previousSnapshot()
	resumeStaging()
	await(publishing, "final publication")
	type preferenceResult struct {
		duration time.Duration
		status   int
	}
	const requests = 8
	results := make(chan preferenceResult, requests)
	for range requests {
		go func() {
			start := time.Now()
			status, _ := f.send(http.MethodPost, "/api/preferences", ownerToken, `{"audioRole":"main"}`)
			results <- preferenceResult{time.Since(start), status}
		}()
	}
	await(changed, "catalogue mutations before commit")
	previousSnapshot()
	resumePublishing()
	durations := make([]time.Duration, 0, requests)
	refused := 0
	for range requests {
		result := <-results
		durations = append(durations, result.duration)
		if result.status != http.StatusOK {
			refused++
			t.Logf("preferences returned HTTP %d in %s", result.status, result.duration)
		}
	}
	slices.Sort(durations)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	t.Logf("%d files published in %s; %d preferences refusals in %d requests; median %s, p95 %s",
		files, time.Since(began), refused, requests, durations[requests/2], durations[requests-1])
	if refused != 0 {
		t.Fatalf("%d preferences writes failed during publication", refused)
	}
	scanAssertCount(t, f, "SELECT count(*) FROM files WHERE library_id='films' AND present=1", files)
	scanAssertCount(t, f, "SELECT count(*) FROM files WHERE id='old-scan-file' AND present=0", 1)
	scanAssertCount(t, f, "SELECT count(*) FROM library_sources WHERE id='films' AND discovered=? AND missing=1", 1, files)
}

func loadScanBindings(t *testing.T, f *fixture) {
	t.Helper()
	schema, err := os.ReadFile("testdata/library-scan-bindings.sql")
	if err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, f.raw, string(schema))
}

func TestLibraryScanRechecksBindingsAfterStaging(t *testing.T) {
	f := newFixture(t)
	loadScanBindings(t, f)
	storetest.Exec(t, f.raw, `INSERT INTO titles (id,name) VALUES ('before-scan','Before'),('during-scan','During');
		INSERT INTO files (id,title_id,path,mime,library_id) VALUES ('existing-file','before-scan','/media/films/existing.mp4','video/mp4','films')`)
	commit := scanCommit{
		root:       scanRoot{Library: media.Library{ID: "films", Name: "Films", Kind: "movies"}},
		configured: map[string]bool{"films": true},
		outcome:    scanOutcome{State: "ready"},
		items: []*scanItem{{
			scanLocated: scanLocated{verified: "/media/films/existing.mp4"},
			id:          "existing-file", title: "before-scan", name: "Before", mime: "video/mp4",
			basis: &scanBasis{id: "existing-file", title: "before-scan"},
			probe: scanProbe{ok: true, duration: float64(120)},
		}},
	}
	write := func(work func(scanWriter) error) error {
		return f.kernel.BackgroundWrite(t.Context(), func(b *api.Background) error { return work(b) })
	}
	access := scanAccess{kernel: f.kernel, write: write}
	err := commit.publish(access, func(scanWriter) error { return nil }, func() error {
		storetest.Exec(t, f.raw, "UPDATE files SET title_id='during-scan' WHERE id='existing-file'")
		return nil
	})
	var refusal *scanFailure
	if !errors.As(err, &refusal) || refusal.status != http.StatusConflict {
		t.Fatalf("publication did not refuse changed binding: %v", err)
	}
	scanAssertCount(t, f, "SELECT count(*) FROM files WHERE id='existing-file' AND title_id='during-scan' AND duration=0", 1)
	scanAssertCount(t, f, "SELECT count(*) FROM library_sources WHERE id='films'", 0)
	scanAssertCount(t, f, "SELECT count(*) FROM library_probes WHERE library_id='films'", 0)
	if err := write(func(w scanWriter) error {
		var count int
		if err := w.QueryRow("SELECT count(*) FROM temp.lantern_scan_stage").Scan(&count); err != nil {
			return err
		}
		if count != 0 {
			return fmt.Errorf("%d staged items remained after a refused publication", count)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestInterruptedLibraryScanClearsStagingAfterWriterContention(t *testing.T) {
	f := newFixture(t)
	db := limitedDeliveryDatabase(t, f)
	kernel := api.NewKernel(api.Options{Store: db})
	t.Cleanup(kernel.Close)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	commit := scanCommit{}
	for index := range scanStageBatch + 1 {
		id := fmt.Sprintf("file-%d", index)
		commit.items = append(commit.items, &scanItem{
			scanLocated: scanLocated{verified: "/media/" + id + ".mp4"},
			id:          id,
		})
	}
	write := func(work func(scanWriter) error) error {
		return kernel.BackgroundWrite(ctx, func(w *api.Background) error { return work(w) })
	}
	contending, release := make(chan struct{}), make(chan struct{})
	releaseWriter := sync.OnceFunc(func() { close(release) })
	defer releaseWriter()
	writerDone, scanDone := make(chan error, 1), make(chan error, 1)
	go func() {
		scanDone <- commit.publish(scanAccess{kernel: kernel, write: write}, func(scanWriter) error { return nil }, func() error {
			go func() {
				writerDone <- db.Write(t.Context(), func(tx *store.Tx) error {
					var count int
					if err := tx.QueryRow(t.Context(), "SELECT count(*) FROM temp.lantern_scan_stage").Scan(&count); err != nil {
						return err
					}
					if count != len(commit.items) {
						return fmt.Errorf("staged %d items before interruption, want %d", count, len(commit.items))
					}
					close(contending)
					<-release
					return nil
				})
			}()
			select {
			case <-contending:
				cancel()
				return ctx.Err()
			case err := <-writerDone:
				return err
			}
		})
	}()
	select {
	case <-contending:
	case err := <-scanDone:
		t.Fatalf("scan finished before writer contention: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("writer did not reach contention")
	}
	var scanErr error
	finished := false
	select {
	case scanErr = <-scanDone:
		finished = true
	case <-time.After(500 * time.Millisecond):
	}
	releaseWriter()
	if err := <-writerDone; err != nil {
		t.Fatal(err)
	}
	if !finished {
		scanErr = <-scanDone
	}
	if !errors.Is(scanErr, context.Canceled) {
		t.Fatalf("interrupted scan returned %v", scanErr)
	}
	if err := db.Write(t.Context(), func(tx *store.Tx) error {
		var count int
		if err := tx.QueryRow(t.Context(), "SELECT count(*) FROM temp.lantern_scan_stage").Scan(&count); err != nil {
			return err
		}
		if count != 0 {
			return fmt.Errorf("%d staged items remained after an interrupted scan", count)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}
