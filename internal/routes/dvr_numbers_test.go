package routes

import (
	"lantern/internal/api"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
	"math"
	"testing"
)

func TestStoredDVRNumericLimitsMatchNode(t *testing.T) {
	f := newFixture(t)
	for _, tt := range []struct {
		value   any
		lead    int64
		padding bool
	}{
		{0.0, 0, true},
		{-1.0, 120, false},
		{1.5, 120, false},
		{30.0, 30, true},
		{float64(1<<53 - 1), 120, false},
		{1e308, 120, false},
		{math.Inf(1), 120, false},
		{math.Inf(-1), 120, false},
		{"0x1e", 120, false},
		{"", 120, false},
	} {
		storetest.Exec(t, f.raw, "INSERT OR REPLACE INTO dvr_tuner_policy (id,lead_seconds) VALUES (1,?)", tt.value)
		err := f.kernel.BackgroundRead(t.Context(), func(b *api.Background) error {
			policy, err := readDVRTunerPolicy(b)
			if err != nil {
				return err
			}
			if policy.lead != tt.lead {
				t.Errorf("lead %v: got %d, want %d", tt.value, policy.lead, tt.lead)
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
		if got := validRecordingPadding(tt.value, 0.0); got != tt.padding {
			t.Errorf("padding %v: valid %t, want %t", tt.value, got, tt.padding)
		}
	}
	captures := []dvrForecast{
		{id: "a", start: 5.25, end: 9.5, priority: 2.25, channel: "a"},
		{id: "b", start: 5.25, end: 8.5, priority: 2.5, channel: "b"},
	}
	forecast := forecastDVR(captures, 1, nil, 5)
	if forecast["b"] != 5.25 || forecast["a"] != 8.5 {
		t.Fatalf("fractional priority and window: %v", forecast)
	}
	if outcome := captureResult(nil, false, true, 10000, 12000.25); outcome.state != "partial" {
		t.Fatalf("recording ended a fraction too early: %+v", outcome)
	}
}

func TestConfiguredNumericPlaybackLimits(t *testing.T) {
	for _, tt := range []struct {
		raw         string
		slots       int
		cache, trim int64
	}{
		{"", 2, 0, 8 << 30},
		{"0", 2, 0, 8 << 30},
		{"-1", 1, 0, 8 << 30},
		{"0.25", 1, 262144, 262144},
		{"0x2", 2, 2097152, 2097152},
		{"9007199254740991", 4, math.MaxInt64 / 2, math.MaxInt64},
		{"9007199254740992", 4, math.MaxInt64 / 2, math.MaxInt64},
		{"1e308", 4, 0, math.MaxInt64},
		{"1e100", 4, math.MaxInt64 / 2, math.MaxInt64},
		{"Infinity", 2, 0, math.MaxInt64},
		{"-Infinity", 2, 0, 8 << 30},
		{"NaN", 2, 0, 8 << 30},
	} {
		trim := dvrTrim{dvr: &DVRCapture{live: &liveRoutes{env: recordingEnv{tv: nodeenv.TV{RecordingEditsSourceMB: tt.raw}}}}}
		if slots, bytes, source := playbackSlotLimit(tt.raw), playbackCacheBytes(tt.raw), trim.trimSourceBudget(); slots != tt.slots || bytes != tt.cache || source != tt.trim {
			t.Errorf("%q: slots=%d bytes=%d source=%d, want %d %d %d", tt.raw, slots, bytes, source, tt.slots, tt.cache, tt.trim)
		}
	}
}
