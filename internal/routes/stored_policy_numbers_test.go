package routes

import (
	"testing"

	"lantern/internal/media"
	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

func TestStoredDwellRoundingMatchesNodeForLargeIntegralDayCounts(t *testing.T) {
	for _, tt := range []struct {
		name        string
		dwell, days float64
	}{
		{"ordinary tie", 129600000, 2},
		{"large even days", 3.8911100780481085e23, 4503599627370496},
		{"large odd days", 3.891110078048109e23, 4503599627370497},
		{"negative large odd days", -3.891110078048109e23, -4503599627370497},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var value store.Value
			if err := value.Scan(tt.dwell); err != nil {
				t.Fatal(err)
			}
			row := media.Row{"dwell_ms": value}
			if got := purgePolicyDTO(row).DwellDays; got != tt.days {
				t.Errorf("recording dwell days %.0f, want %.0f", got, tt.days)
			}
			if got := libraryPurgePolicyDTO(row).DwellDays; got != tt.days {
				t.Errorf("library dwell days %.0f, want %.0f", got, tt.days)
			}
		})
	}
}

func TestStoredRecordingPolicyStatusShowsMalformedPeriods(t *testing.T) {
	f := newPurgeTestFixture(t)
	tests := []struct {
		name, table, column, path, key string
		value                          any
		want                           any
	}{
		{"retention text", "recording_retention_policy", "days", recordingRetentionPath + "/status", "days", "bad period", "bad period"},
		{"retention null", "recording_retention_policy", "days", recordingRetentionPath + "/status", "days", nil, nil},
		{"retention infinity", "recording_retention_policy", "days", recordingRetentionPath + "/status", "days", 1.0e307, 1.0e307},
		{"purge text", "recording_purge_policy", "dwell_ms", recordingPurgePath + "/status", "dwellDays", "bad period", nil},
		{"purge empty", "recording_purge_policy", "dwell_ms", recordingPurgePath + "/status", "dwellDays", "", float64(0)},
		{"purge numeric text", "recording_purge_policy", "dwell_ms", recordingPurgePath + "/status", "dwellDays", "0x5265c00", float64(1)},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			storetest.Exec(t, f.raw, "UPDATE "+tt.table+" SET "+tt.column+"=?", tt.value)
			status, body := f.send("GET", "/api/"+tt.path, ownerToken, "")
			policy := cleanupObject(t, status, body, 200)["policy"].(map[string]any)
			if got, exists := policy[tt.key]; !exists || got != tt.want {
				t.Fatalf("%s = %v, want %v", tt.key, got, tt.want)
			}
		})
	}
}
