package routes

import (
	"lantern/internal/api"
	"lantern/internal/store/storetest"
	"math"
	"testing"
	"time"
)

func TestRetentionPollUsesNodeTimerBoundaries(t *testing.T) {
	for _, tt := range []struct {
		stored any
		due    bool
		delay  time.Duration
	}{
		{0.0, true, time.Second},
		{-1.0, true, time.Second},
		{10000.25, false, time.Second},
		{11000.75, false, time.Second},
		{14999.9, false, 4999 * time.Millisecond},
		{float64(1<<53 - 1), false, time.Hour},
		{float64(1 << 53), false, time.Hour},
		{1e308, false, time.Hour},
		{math.Inf(1), false, time.Hour},
		{math.Inf(-1), true, time.Second},
		{math.NaN(), false, time.Millisecond},
		{"0x4000", false, 6384 * time.Millisecond},
		{"", true, time.Second},
		{nil, true, time.Second},
	} {
		if due, delay := retentionPoll(tt.stored, 10000); due != tt.due || delay != tt.delay {
			t.Errorf("%v gave (%t, %s), want (%t, %s)", tt.stored, due, delay, tt.due, tt.delay)
		}
	}
}

func TestLibraryRetentionUsesNumericParticipantAge(t *testing.T) {
	f := newFixture(t)
	for _, tt := range []struct {
		profile, account any
		rating           any
		visible          bool
	}{
		{0, 18, 8.0, false},
		{-1, nil, 0.0, false},
		{12.5, 18, 12.25, true},
		{1<<53 - 1, nil, 16.0, true},
		{1e308, 18, 16.0, true},
		{math.Inf(1), nil, 16.0, true},
		{math.Inf(-1), nil, 16.0, false},
		{"bad", 18, 16.0, false},
		{"0xc", 18, 16.0, false},
		{"", 18, 1.0, false},
		{nil, nil, nil, true},
		{16, 18, nil, false},
	} {
		storetest.Exec(t, f.raw, "UPDATE profiles SET age_limit=? WHERE id='owner'", tt.profile)
		storetest.Exec(t, f.raw, "UPDATE accounts SET age_limit=? WHERE id='home'", tt.account)
		err := f.kernel.BackgroundRead(t.Context(), func(b *api.Background) error {
			scope, err := readLibraryRetentionScope(b)
			if err != nil {
				return err
			}
			for _, viewer := range scope.participants {
				if viewer.id == "owner" {
					if got := viewer.canSee(tt.rating); got != tt.visible {
						t.Errorf("age limits %v and %v, rating %v: got %t, want %t", tt.profile, tt.account, tt.rating, got, tt.visible)
					}
					return nil
				}
			}
			t.Fatal("missing owner")
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
}

func TestStoredRetentionCursorDoesNotTruncate(t *testing.T) {
	for _, tt := range []struct {
		stored  any
		index   int
		invalid bool
	}{
		{0.0, 0, false},
		{-1.0, 0, true},
		{1.5, 0, true},
		{4.5, 4, false},
		{float64(1<<53 - 1), 4, false},
		{float64(1 << 53), 4, false},
		{1e308, 4, false},
		{math.Inf(1), 4, false},
		{math.Inf(-1), 0, true},
		{math.NaN(), 0, true},
		{"0x3", 0, true},
		{"0x4", 4, false},
		{"", 0, true},
		{nil, 0, true},
	} {
		index, err := retentionCursorIndex(tt.stored, 4)
		if index != tt.index || (err != nil) != tt.invalid {
			t.Errorf("%v gave (%d, %v), want index %d, invalid %t", tt.stored, index, err, tt.index, tt.invalid)
		}
	}
}
