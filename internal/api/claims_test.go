package api

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"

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
