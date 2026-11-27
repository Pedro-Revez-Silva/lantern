package store

import (
	"testing"
	"time"
)

var testFairness = Fairness{Window: 25 * time.Millisecond, BurstWrites: 3, BurstHeld: 2 * time.Millisecond}

type clock struct{ now time.Time }

func (c *clock) write(b *budget, held time.Duration, contended bool) {
	began := c.now
	c.now = c.now.Add(held)
	b.record(began, c.now, contended)
}

func TestQueuedWritesRunBackToBackUntilTheBurstHasItsWrites(t *testing.T) {
	b, c := &budget{fairness: testFairness}, &clock{now: time.Unix(1, 0)}
	for i := range 3 {
		if wait := b.delay(c.now); wait != 0 {
			t.Fatalf("write %d of a contended burst waited %s", i+1, wait)
		}
		c.write(b, 100*time.Microsecond, true)
	}
	if wait := b.delay(c.now); wait != testFairness.Window {
		t.Fatalf("the write after a full burst waits %s, want the whole window", wait)
	}
	c.now = c.now.Add(testFairness.Window - time.Millisecond)
	if wait := b.delay(c.now); wait != time.Millisecond {
		t.Fatalf("waits %s with 1 ms of the window left", wait)
	}
	c.now = c.now.Add(time.Millisecond)
	if wait := b.delay(c.now); wait != 0 {
		t.Fatalf("after a free window the next write waits %s", wait)
	}
	c.write(b, 100*time.Microsecond, true)
	if wait := b.delay(c.now); wait != 0 {
		t.Fatalf("a free window did not start a new burst: %s", wait)
	}
}

func TestTheHeldTimeBudgetEndsABurstBeforeItsWriteCount(t *testing.T) {
	b, c := &budget{fairness: testFairness}, &clock{now: time.Unix(1, 0)}
	c.write(b, 1500*time.Microsecond, true)
	if wait := b.delay(c.now); wait != 0 {
		t.Fatalf("1.5 ms of 2 ms held already waits %s", wait)
	}
	c.write(b, 600*time.Microsecond, true)
	if wait := b.delay(c.now); wait != testFairness.Window {
		t.Fatalf("2.1 ms held, the next write waits %s, want the whole window", wait)
	}
}

func TestALongTransactionIsFollowedByAWindow(t *testing.T) {
	b, c := &budget{fairness: testFairness}, &clock{now: time.Unix(1, 0)}
	c.write(b, 10*time.Millisecond, true)
	if wait := b.delay(c.now); wait != testFairness.Window {
		t.Fatalf("after one 10 ms transaction the next write waits %s, want the whole window", wait)
	}
}

func TestAWriteNobodyWaitedBehindStillGetsItsWindow(t *testing.T) {
	b, c := &budget{fairness: testFairness}, &clock{now: time.Unix(1, 0)}
	c.write(b, 100*time.Microsecond, false)
	c.now = c.now.Add(5 * time.Millisecond)
	if wait := b.delay(c.now); wait != 20*time.Millisecond {
		t.Fatalf("a write arriving 5 ms after an uncontended one waits %s, want the rest of the window", wait)
	}
}

func TestIdleTimeResetsTheBudget(t *testing.T) {
	b, c := &budget{fairness: testFairness}, &clock{now: time.Unix(1, 0)}
	c.write(b, 100*time.Microsecond, true)
	c.write(b, 100*time.Microsecond, true)
	c.now = c.now.Add(time.Second)
	if wait := b.delay(c.now); wait != 0 {
		t.Fatalf("after a second idle the write waits %s", wait)
	}
	for i := range 3 {
		if wait := b.delay(c.now); wait != 0 {
			t.Fatalf("write %d after the reset waited %s", i+1, wait)
		}
		c.write(b, 100*time.Microsecond, true)
	}
	if b.delay(c.now) == 0 {
		t.Fatal("the burst after an idle reset had more than its writes")
	}
}

func TestABudgetOfOneIsTheOldGapAfterEveryWrite(t *testing.T) {
	b, c := &budget{fairness: Fairness{Window: 25 * time.Millisecond, BurstWrites: 1, BurstHeld: time.Second}}, &clock{now: time.Unix(1, 0)}
	c.write(b, 100*time.Microsecond, true)
	if wait := b.delay(c.now); wait != 25*time.Millisecond {
		t.Fatalf("waits %s", wait)
	}
}

func TestFairnessSettingsMustBePositive(t *testing.T) {
	for _, f := range []Fairness{{0, 1, time.Millisecond}, {time.Millisecond, 0, time.Millisecond}, {time.Millisecond, 1, 0}} {
		if f.validate() == nil {
			t.Errorf("%+v accepted", f)
		}
	}
}
