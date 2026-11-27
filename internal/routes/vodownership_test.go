package routes

import (
	"context"
	"syscall"
	"testing"

	"lantern/internal/api"
)

type ownershipFixture struct {
	*vodFixture
	o     *vodOwnership
	scope []api.ClaimResource
}

func newOwnershipFixture(t *testing.T) *ownershipFixture {
	f := newVodFixture(t)
	o := newVodOwnership()
	o.start(f.kernel)
	t.Cleanup(o.drains.Wait)
	var info syscall.Stat_t
	if err := syscall.Stat(f.moviePath, &info); err != nil {
		t.Fatal(err)
	}
	return &ownershipFixture{vodFixture: f, o: o, scope: []api.ClaimResource{api.FileScope("movie", "films", uint64(info.Dev), info.Ino)}}
}

func (f *ownershipFixture) live(claim *api.Claim) error {
	return f.kernel.BackgroundRead(context.Background(), claim.CheckBackground)
}

func (f *ownershipFixture) claims() int {
	return count(f.t, f.fixture, "SELECT COUNT(*) FROM media_claims")
}

func (f *ownershipFixture) owned() (*vodOwner, *vodRead) {
	f.t.Helper()
	owner, err := f.o.open(context.Background(), f.scope)
	if err != nil {
		f.t.Fatal(err)
	}
	read, err := f.o.admit(f.live, owner, false)
	if err != nil {
		f.t.Fatal(err)
	}
	return owner, read
}

func TestAStopDuringTheFenceWaitWinsOverTheDelivery(t *testing.T) {
	f := newOwnershipFixture(t)
	owner, read := f.owned()
	err := read.delivered(context.Background(), func() error {
		if n := f.claims(); n != 2 {
			t.Errorf("%d claims during the recheck; the provisional fence must exist by then", n)
		}
		f.o.end(owner, true)
		return nil
	})
	if errMessage(err) != messageVodGone {
		t.Fatalf("a stopped owner finished its delivery: %v", err)
	}
	read.done()
	if owner.delivered {
		t.Fatal("a stopped owner was marked delivered")
	}
	f.waitForNoClaims("a stopped owner left its fence")
	if state := f.o.state(); state.Owners != 0 || state.Fences != 0 {
		t.Fatalf("%+v", state)
	}
}

func TestTrackingDuringTheFenceWaitWinsAndLeavesNoUnknownViewer(t *testing.T) {
	f := newOwnershipFixture(t)
	owner, read := f.owned()
	if err := read.delivered(context.Background(), func() error { return f.o.track(owner) }); err != nil {
		t.Fatal(err)
	}
	if owner.delivered {
		t.Fatal("a tracked owner was recorded as an unknown viewer")
	}
	if state := f.o.state(); state.Fences != 0 || state.Tracked != 1 {
		t.Fatalf("the provisional fence outlived the tracking: %+v", state)
	}
	read.done()
	f.o.end(owner, true)
	f.waitForNoClaims("claims after a tracked owner stopped")
	delivered, read := f.owned()
	if err := read.delivered(context.Background(), func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	if err := f.o.track(delivered); errMessage(err) != messageVodUntrackedOpened {
		t.Fatalf("tracking after an untracked delivery: %v", err)
	}
	read.done()
	f.o.end(delivered, true)
	f.waitForNoClaims("claims after an explicit stop")
}

func TestACutoverDuringTheFenceWaitRefusesTheDelivery(t *testing.T) {
	f := newOwnershipFixture(t)
	owner, read := f.owned()
	f.enableLibraryPolicy("active")
	err := read.delivered(context.Background(), func() error {
		return f.kernel.BackgroundRead(context.Background(), func(b *api.Background) error { return f.o.observe(b) })
	})
	if errMessage(err) != messageVodUntrackedRefused {
		t.Fatalf("a delivery committed after the cutover: %v", err)
	}
	if owner.delivered {
		t.Fatal("the owner was marked delivered after the cutover")
	}
	read.done()
	f.o.drains.Wait()
	f.waitForNoClaims("the cutover left claims")
}

func TestARawFenceIsRetainedOnlyAfterTheRecheckThatFollowsIt(t *testing.T) {
	f := newOwnershipFixture(t)
	resource := f.scope[0]
	read, err := f.o.rawRead(resource, false)
	if err != nil {
		t.Fatal(err)
	}
	changed := api.Fail(409, messageFileChanged)
	if err := read.delivered(context.Background(), func() error { return changed }); err != changed {
		t.Fatalf("a failed recheck: %v", err)
	}
	if n := f.claims(); n != 0 {
		t.Fatalf("%d claims after the recheck refused the delivery", n)
	}
	ctx, cancel := context.WithCancel(context.Background())
	if err := read.delivered(ctx, func() error {
		cancel()
		return nil
	}); errMessage(err) != messageVodUntrackedRefused {
		t.Fatalf("a delivery whose request ended during the wait: %v", err)
	}
	if n := f.claims(); n != 0 {
		t.Fatalf("%d claims after the request ended during the wait", n)
	}
	cancelled, stop := context.WithCancel(context.Background())
	stop()
	if err := read.delivered(cancelled, func() error { return nil }); err == nil {
		t.Fatal("a fence was acquired for a request that had already ended")
	}
	if err := read.delivered(context.Background(), func() error {
		if n := f.claims(); n != 1 {
			t.Errorf("%d claims during the recheck", n)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	read.done()
	if state := f.o.state(); state.Fences != 1 || f.claims() != 1 {
		t.Fatalf("the delivered raw read did not leave its permanent fence: %+v", state)
	}
}
