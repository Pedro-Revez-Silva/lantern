package routes

import (
	"math"
	"testing"

	"lantern/internal/jsdate"
	"lantern/internal/media"
	"lantern/internal/store"
)

func TestCatchupUsesStoredWindowWithoutIntegerConversion(t *testing.T) {
	iso := func(value int64) store.Value {
		t.Helper()
		text, err := jsdate.ISOString(float64(value))
		if err != nil {
			t.Fatal(err)
		}
		var stamp store.Value
		if err := stamp.Scan(text); err != nil {
			t.Fatal(err)
		}
		return stamp
	}
	row := media.Row{"starts_at": iso(now - 5400000), "ends_at": iso(now - 3600000)}
	for _, tt := range []struct {
		window   any
		eligible bool
	}{
		{0.0, false},
		{-1.0, false},
		{1.25, false},
		{1.5, true},
		{float64(1<<53 - 1), true},
		{float64(1 << 53), true},
		{1e308, true},
		{math.Inf(1), true},
		{math.Inf(-1), false},
		{math.NaN(), true},
		{"0x2", true},
		{"", false},
		{nil, false},
	} {
		_, eligible, err := catchupTimes(row, now, tt.window)
		if err != nil || eligible != tt.eligible {
			t.Errorf("window %v, got %t and %v, want eligible %t", tt.window, eligible, err, tt.eligible)
		}
	}
}
