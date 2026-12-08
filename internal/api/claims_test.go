package api

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

const nodeClaimSchema = `CREATE TABLE IF NOT EXISTS media_claims (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('scan','playback','cache','import','conversion','capture','trim','lifecycle')),
      lease_until INTEGER NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS media_claim_resources (
      claim_id TEXT NOT NULL REFERENCES media_claims(id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL, scope TEXT NOT NULL CHECK(scope IN ('file','library','recording','asset')),
      target_id TEXT NOT NULL, library_id TEXT, device TEXT, inode TEXT,
      CHECK((device IS NULL)=(inode IS NULL)), PRIMARY KEY(claim_id,ordinal)
    );`

func claimFixture(t *testing.T) *fixture {
	f := newFixture(t)
	storetest.Exec(t, f.raw, nodeClaimSchema)
	return f
}

func refusedWith(t *testing.T, err error, status int, message string) {
	t.Helper()
	var known *Error
	if !errors.As(err, &known) || known.Status != status || known.Message != message {
		t.Fatalf("got %v, want %d %q", err, status, message)
	}
}

func TestAPlaybackClaimIsStoredAsNodeStoresIt(t *testing.T) {
	f := claimFixture(t)
	claim, err := f.kernel.AcquireClaim(context.Background(), "playback", []ClaimResource{ArchiveScope(), RecordingScope("r1")})
	if err != nil {
		t.Fatal(err)
	}
	defer claim.Release()
	var kind string
	var lease, created int64
	if err := f.raw.QueryRow("SELECT kind,lease_until,created_at FROM media_claims").Scan(&kind, &lease, &created); err != nil || kind != "playback" || lease != created+ClaimLeaseMs || created != f.now.Load() {
		t.Fatalf("%s %d %d %v", kind, lease, created, err)
	}
	rows, err := f.raw.Query("SELECT ordinal,scope,target_id,COALESCE(library_id,'NULL') FROM media_claim_resources ORDER BY ordinal")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var got []string
	for rows.Next() {
		var ordinal int
		var scope, target, library string
		if err := rows.Scan(&ordinal, &scope, &target, &library); err != nil {
			t.Fatal(err)
		}
		got = append(got, scope+":"+target+":"+library)
	}
	want := []string{"library:archive:recordings:archive:recordings", "recording:r1:archive:recordings"}
	if len(got) != 2 || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("resources %v, Node stores %v", got, want)
	}
}

func TestKernelCloseCancelsActiveClaimRenewals(t *testing.T) {
	f := claimFixture(t)
	resources := []ClaimResource{RecordingScope("r1")}
	claim, err := f.kernel.AcquireClaim(t.Context(), "playback", resources)
	if err != nil {
		t.Fatal(err)
	}
	f.kernel.Close()
	select {
	case <-claim.Done():
	default:
		t.Fatal("a claim can still renew after the kernel closed")
	}
	_, err = f.kernel.AcquireClaim(t.Context(), "playback", resources)
	refusedWith(t, err, 499, messageStopping)
}

func TestALifecycleClaimRefusesPlaybackAndPlaybackDoesNotRefusePlayback(t *testing.T) {
	f := claimFixture(t)
	first, err := f.kernel.AcquireClaim(context.Background(), "playback", []ClaimResource{RecordingScope("r1")})
	if err != nil {
		t.Fatal(err)
	}
	second, err := f.kernel.AcquireClaim(context.Background(), "playback", []ClaimResource{RecordingScope("r1")})
	if err != nil {
		t.Fatalf("two playback claims conflict: %v", err)
	}
	second.Release()
	_, err = f.kernel.AcquireClaim(context.Background(), "lifecycle", []ClaimResource{ArchiveScope()})
	refusedWith(t, err, 409, messageClaimConflict)
	if !first.Release() {
		t.Fatal("release failed")
	}
	storetest.Exec(t, f.raw, "INSERT INTO media_claims VALUES ('old','o','lifecycle',1,1)")
	storetest.Exec(t, f.raw, "INSERT INTO media_claim_resources VALUES ('old',0,'asset','"+hexAsset+"',NULL,NULL,NULL)")
	_, err = f.kernel.AcquireClaim(context.Background(), "playback", []ClaimResource{AssetScope(hexAsset)})
	refusedWith(t, err, 409, messageClaimConflict)
	_, err = f.kernel.AcquireClaim(context.Background(), "playback", []ClaimResource{ArchiveScope()})
	refusedWith(t, err, 409, messageClaimConflict)
	_, err = f.kernel.AcquireClaim(context.Background(), "playback", []ClaimResource{RecordingScope("r2")})
	if err != nil {
		t.Fatalf("an asset claim without a parent tag fences only its asset and the archive parent: %v", err)
	}
}

const hexAsset = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

func TestAClaimIsLostWhenItsLeaseExpiresOrItsRowIsGone(t *testing.T) {
	f := claimFixture(t)
	claim, err := f.kernel.AcquireClaim(context.Background(), "playback", []ClaimResource{RecordingScope("r1")})
	if err != nil {
		t.Fatal(err)
	}
	f.now.Add(ClaimLeaseMs - 1)
	if err := claim.Renew(context.Background()); err != nil {
		t.Fatal(err)
	}
	f.now.Add(ClaimLeaseMs - 1)
	if err := claim.Renew(context.Background()); err != nil {
		t.Fatalf("a renewed claim lapsed: %v", err)
	}
	f.now.Add(ClaimLeaseMs)
	refusedWith(t, claim.Renew(context.Background()), 409, messageClaimLost)
	other, err := f.kernel.AcquireClaim(context.Background(), "playback", []ClaimResource{RecordingScope("r1")})
	if err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, f.raw, "DELETE FROM media_claims")
	refusedWith(t, other.Renew(context.Background()), 409, messageClaimLost)
}

func TestClaimScopesAreValidatedAsNodeValidatesThem(t *testing.T) {
	f := claimFixture(t)
	for _, resources := range [][]ClaimResource{nil, {RecordingScope("bad id")}, {RecordingScope("")}} {
		_, err := f.kernel.AcquireClaim(context.Background(), "playback", resources)
		refusedWith(t, err, 500, messageClaimScope)
	}
	_, err := f.kernel.AcquireClaim(context.Background(), "playback", []ClaimResource{RecordingScope("r"), RecordingScope("r")})
	refusedWith(t, err, 500, messageClaimDuplicate)
}

func TestTheGrantTouchIsAnEphemeralWriteOfOnlyItsSessionRow(t *testing.T) {
	f := newFixture(t)
	var seen []string
	stop := f.store.WatchWrites(func(class store.Durability, table string) {
		seen = append(seen, fmt.Sprint(class == store.Ephemeral, " ", table))
	})
	defer stop()
	f.do(call{path: "/api/probe", cookie: signedIn(cookieToken)}).expect(t, 200, ownerAnswer(cookieToken))
	if len(seen) != 1 || seen[0] != "true account_sessions" {
		t.Fatalf("the touch wrote %v", seen)
	}
}

func TestClaimWritesAreEphemeralAndTouchOnlyTheClaimTables(t *testing.T) {
	f := claimFixture(t)
	var seen []string
	stop := f.store.WatchWrites(func(class store.Durability, table string) {
		if class != store.Ephemeral || (table != "media_claims" && table != "media_claim_resources") {
			seen = append(seen, fmt.Sprint(class, " ", table))
		}
	})
	defer stop()
	claim, err := f.kernel.AcquireClaim(context.Background(), "playback", []ClaimResource{RecordingScope("r1")})
	if err != nil {
		t.Fatal(err)
	}
	if err := claim.Renew(context.Background()); err != nil {
		t.Fatal(err)
	}
	claim.Release()
	if len(seen) != 0 {
		t.Fatalf("claim writes outside the ephemeral claim tables: %v", seen)
	}
}

func TestEphemeralWritesAreOnlyTheReviewedOnes(t *testing.T) {
	reasons := map[string]string{
		"VOD playback metrics":                   "telemetry samples may be lost after a power failure",
		"media claim acquire, renew and release": "a claim is a lease held by a live reader; after a power loss the reader is gone and the lease would expire anyway",
		"recording playback progress":            "losing the last few seconds of a resume position is harmless",
		"household grant activity touch":         "last-seen is best effort already; the kernel skips it whenever the lock is busy",
	}
	if len(EphemeralWrites) != len(reasons) {
		t.Fatalf("%d ephemeral writes, %d reviewed; every ephemeral write needs a reviewed reason here", len(EphemeralWrites), len(reasons))
	}
	for _, write := range EphemeralWrites {
		if reasons[write.Name] == "" || len(write.Tables) == 0 {
			t.Errorf("%q is ephemeral without a reviewed reason or tables", write.Name)
		}
	}
}

func TestAClaimSurvivesConcurrentRenewsChecksLossAndRelease(t *testing.T) {
	f := claimFixture(t)
	for range 4 {
		claim, err := f.kernel.AcquireClaim(context.Background(), "playback", []ClaimResource{RecordingScope("r1")})
		if err != nil {
			t.Fatal(err)
		}
		var group sync.WaitGroup
		for range 8 {
			group.Go(func() { _ = claim.Renew(context.Background()) })
			group.Go(func() { _ = claim.live(context.Background(), f.store) })
			group.Go(func() { _ = claim.Lost() })
			group.Go(func() { claim.Release() })
		}
		group.Wait()
		if !claim.Lost() {
			t.Fatal("a released claim is not lost")
		}
	}
}

type fullQueue struct {
	store   *store.Store
	unblock chan struct{}
	done    chan error
}

func fillTheWriteQueue(t *testing.T, s *store.Store) *fullQueue {
	t.Helper()
	q := &fullQueue{store: s, unblock: make(chan struct{}), done: make(chan error, 2)}
	filled := false
	defer func() {
		if !filled {
			close(q.unblock)
		}
	}()
	entered := make(chan struct{})
	go func() {
		q.done <- s.Write(context.Background(), func(*store.Tx) error {
			close(entered)
			<-q.unblock
			return nil
		})
	}()
	select {
	case <-entered:
	case err := <-q.done:
		t.Fatalf("the queue holder exited before reaching its transaction: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("the queue holder never reached its transaction")
	}
	go func() {
		for {
			err := s.Write(context.Background(), func(*store.Tx) error { return nil })
			if !errors.Is(err, store.ErrOverloaded) {
				q.done <- err
				return
			}
			time.Sleep(time.Millisecond)
		}
	}()
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	deadline := time.Now().Add(5 * time.Second)
	for !errors.Is(s.Write(cancelled, func(*store.Tx) error { return nil }), store.ErrOverloaded) {
		if time.Now().After(deadline) {
			t.Fatal("the write queue never filled")
		}
		time.Sleep(time.Millisecond)
	}
	filled = true
	return q
}

func (q *fullQueue) drain(t *testing.T) {
	t.Helper()
	close(q.unblock)
	for range 2 {
		if err := <-q.done; err != nil {
			t.Fatal(err)
		}
	}
}

func queueOfOne(t *testing.T, f *fixture) (*store.Store, *Kernel) {
	t.Helper()
	s, err := store.OpenWith(f.store.Path(), store.Limits{WriteWait: 5 * time.Second, WriteQueue: 1, Fairness: store.DefaultFairness})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s, NewKernel(Options{Store: s, Clock: func() time.Time { return time.UnixMilli(f.now.Load()) }})
}

func TestAReleaseTheLocalWriteQueueRefusesIsRetriedUntilTheRowIsGone(t *testing.T) {
	f := claimFixture(t)
	s, k := queueOfOne(t, f)
	claim, err := k.AcquireClaim(context.Background(), "playback", []ClaimResource{RecordingScope("r1")})
	if err != nil {
		t.Fatal(err)
	}
	queue := fillTheWriteQueue(t, s)
	if claim.Release() {
		t.Fatal("a release the queue refused reported success")
	}
	if n := count(t, f, "SELECT COUNT(*) FROM media_claims"); n != 1 {
		t.Fatalf("%d claim rows while the queue is full", n)
	}
	queue.drain(t)
	deadline := time.Now().Add(5 * time.Second)
	for count(t, f, "SELECT COUNT(*) FROM media_claims") != 0 {
		if time.Now().After(deadline) {
			t.Fatal("the refused release was never retried")
		}
		time.Sleep(5 * time.Millisecond)
	}
	if !claim.Release() {
		t.Fatal("a claim whose row is gone does not report itself released")
	}
	f.now.Add(2 * ClaimLeaseMs)
	lifecycle, err := k.AcquireClaim(context.Background(), "lifecycle", []ClaimResource{RecordingScope("r1")})
	if err != nil {
		t.Fatalf("lifecycle after the retried release: %v", err)
	}
	lifecycle.Release()
}

func TestAReleaseSQLiteRefusesKeepsItsProtectiveRowAsNodeDoes(t *testing.T) {
	f := claimFixture(t)
	claim, err := f.kernel.AcquireClaim(context.Background(), "playback", []ClaimResource{RecordingScope("r1")})
	if err != nil {
		t.Fatal(err)
	}
	holder, err := f.raw.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer holder.Close()
	storetest.ExecConn(t, holder, "BEGIN IMMEDIATE")
	released := claim.Release()
	storetest.ExecConn(t, holder, "COMMIT")
	if released {
		t.Fatal("a release SQLite refused reported success")
	}
	time.Sleep(200 * time.Millisecond)
	if n := count(t, f, "SELECT COUNT(*) FROM media_claims"); n != 1 {
		t.Fatalf("%d claim rows; Node keeps the protective row after a busy release", n)
	}
	f.now.Add(2 * ClaimLeaseMs)
	_, err = f.kernel.AcquireClaim(context.Background(), "lifecycle", []ClaimResource{RecordingScope("r1")})
	refusedWith(t, err, 409, messageClaimConflict)
}

func TestARenewalTheLocalWriteQueueRefusesWaitsInsteadOfLosingTheClaim(t *testing.T) {
	f := claimFixture(t)
	s, k := queueOfOne(t, f)
	claim, err := k.AcquireClaim(context.Background(), "playback", []ClaimResource{RecordingScope("r1")})
	if err != nil {
		t.Fatal(err)
	}
	defer claim.Release()
	queue := fillTheWriteQueue(t, s)
	time.Sleep(time.Duration(ClaimLeaseMs/3)*time.Millisecond + 500*time.Millisecond)
	if claim.Lost() {
		queue.drain(t)
		t.Fatal("the renewal loop gave the claim up because the local write queue was full")
	}
	f.now.Add(ClaimLeaseMs / 3)
	queue.drain(t)
	want := f.now.Load() + ClaimLeaseMs
	deadline := time.Now().Add(5 * time.Second)
	for {
		var lease int64
		if err := f.raw.QueryRow("SELECT lease_until FROM media_claims").Scan(&lease); err != nil {
			t.Fatal(err)
		}
		if lease == want && !claim.Lost() {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("lease %d, lost %v; want the waiting renewal to extend it to %d", lease, claim.Lost(), want)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func count(t *testing.T, f *fixture, query string) int {
	t.Helper()
	var n int
	if err := f.raw.QueryRow(query).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestAFileClaimConflictsThroughItsPhysicalIdentityAsNodesDoes(t *testing.T) {
	f := claimFixture(t)
	playing, err := f.kernel.AcquireClaim(context.Background(), "playback", []ClaimResource{FileScope("file-a", "films", 2049, 18446744073709551615)})
	if err != nil {
		t.Fatal(err)
	}
	defer playing.Release()
	var device, inode string
	if err := f.raw.QueryRow("SELECT device,inode FROM media_claim_resources").Scan(&device, &inode); err != nil || device != "2049" || inode != "18446744073709551615" {
		t.Fatalf("stored %q %q (%v)", device, inode, err)
	}
	_, err = f.kernel.AcquireClaim(context.Background(), "lifecycle", []ClaimResource{FileScope("file-b", "shows", 2049, 18446744073709551615)})
	refusedWith(t, err, 409, messageClaimConflict)
	other, err := f.kernel.AcquireClaim(context.Background(), "lifecycle", []ClaimResource{FileScope("file-c", "shows", 2049, 7)})
	if err != nil {
		t.Fatalf("a different inode conflicted: %v", err)
	}
	other.Release()
	for _, bad := range []ClaimResource{{Scope: "file", ID: "x", Device: "1"}, {Scope: "file", ID: "x", Device: "01", Inode: "2"}, {Scope: "file", ID: "x", Device: "-1", Inode: "2"}, {Scope: "title", ID: "x"}} {
		_, err := f.kernel.AcquireClaim(context.Background(), "playback", []ClaimResource{bad})
		refusedWith(t, err, 500, messageClaimScope)
	}
}

func TestKernelCloseWaitsForRetriedReleasesAndCallsLateClosers(t *testing.T) {
	f := claimFixture(t)
	s, k := queueOfOne(t, f)
	claim, err := k.AcquireClaim(context.Background(), "playback", []ClaimResource{RecordingScope("r1")})
	if err != nil {
		t.Fatal(err)
	}
	queue := fillTheWriteQueue(t, s)
	if claim.Release() {
		t.Fatal("the release was not queued for retry")
	}
	closed := make(chan struct{})
	go func() {
		k.Close()
		close(closed)
	}()
	select {
	case <-closed:
		t.Fatal("Close returned before the retried release finished")
	case <-time.After(100 * time.Millisecond):
	}
	queue.drain(t)
	<-closed
	if n := count(t, f, "SELECT COUNT(*) FROM media_claims"); n != 0 {
		t.Fatalf("%d claims after Close", n)
	}
	called := false
	k.OnClose(func() { called = true })
	if !called {
		t.Fatal("a closer registered after Close was never called")
	}
}
