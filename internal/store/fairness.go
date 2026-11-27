package store

import (
	"fmt"
	"time"
)

type Fairness struct {
	Window      time.Duration
	BurstWrites int
	BurstHeld   time.Duration
}

var DefaultFairness = Fairness{Window: ReleaseGap, BurstWrites: 8, BurstHeld: 5 * time.Millisecond}

func (f Fairness) validate() error {
	if f.Window <= 0 || f.BurstWrites < 1 || f.BurstHeld <= 0 {
		return fmt.Errorf("store: the free window and both burst limits must be positive (got %s, %d, %s)", f.Window, f.BurstWrites, f.BurstHeld)
	}
	return nil
}

type budget struct {
	fairness  Fairness
	released  time.Time
	writes    int
	held      time.Duration
	contended bool
}

func (b *budget) delay(now time.Time) time.Duration {
	if b.released.IsZero() {
		return 0
	}
	free := now.Sub(b.released)
	if free >= b.fairness.Window {
		b.writes, b.held = 0, 0
		return 0
	}
	if b.contended && b.writes < b.fairness.BurstWrites && b.held < b.fairness.BurstHeld {
		return 0
	}
	return b.fairness.Window - free
}

func (b *budget) record(began, ended time.Time, contended bool) {
	b.writes++
	b.held += ended.Sub(began)
	b.released = ended
	b.contended = contended
}
