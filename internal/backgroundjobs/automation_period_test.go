package backgroundjobs

import (
	"context"
	"fmt"
	"math"
	"testing"
	"time"

	"lantern/internal/store/storetest"
)

func TestAutomationUsesNodeMillisecondSchedule(t *testing.T) {
	tests := []struct {
		name, value, state string
		delay              float64
	}{
		{"zero", "0", "waiting", 0},
		{"negative", "-1", "waiting", -60000},
		{"fractional milliseconds", "0.000025", "waiting", 1.5},
		{"fractional below an hour", "59.5", "waiting", 3570000},
		{"one hour", "60", "waiting", 3600000},
		{"fractional above an hour", "60.5", "waiting", 3630000},
		{"empty array", "[]", "waiting", 0},
		{"single interval", "[60]", "waiting", 3600000},
		{"nested interval", "[[60]]", "waiting", 3600000},
		{"array with null", "[null]", "waiting", 0},
		{"multi-item array", "[6,0]", "retry", 30000},
		{"object", "{}", "retry", 30000},
		{"largest safe integer", "9007199254740991", "waiting", 540431955284459450000},
		{"one beyond safe integer", "9007199254740992", "waiting", 540431955284459500000},
		{"large", "1e308", "waiting", math.Inf(1)},
		{"malformed", `"bad"`, "retry", 30000},
		{"numeric string", `"0x2"`, "waiting", 120000},
		{"empty string", `""`, "waiting", 0},
		{"null", "null", "waiting", 0},
		{"missing", "", "waiting", 3600000},
	}
	w, db, _ := workerFixture(t, func() time.Time { return time.UnixMilli(fixtureTime) }, map[string]Handler{
		"library": {Run: func(_ context.Context, a *Attempt) (Outcome, error) {
			return Outcome{State: "waiting", Message: "ready", DelayMS: &a.Config.LibraryDelayMS}, nil
		}},
	})
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			config := `{"library":true,"actorId":"admin","revision":"r"`
			if tt.value != "" {
				config += fmt.Sprintf(`,"libraryMinutes":%s`, tt.value)
			}
			storetest.Exec(t, db, "INSERT OR REPLACE INTO settings VALUES ('automation',?)", config+"}")
			storetest.Exec(t, db, "DELETE FROM background_events")
			storetest.Exec(t, db, "DELETE FROM background_jobs")
			storetest.Exec(t, db, `INSERT INTO background_jobs (id,kind,target,state,signature)
				VALUES ('job','library','default','queued','r')`)
			run(t, w, true)
			var state string
			var next float64
			if err := db.QueryRow("SELECT state,next_at FROM background_jobs WHERE id='job'").Scan(&state, &next); err != nil {
				t.Fatal(err)
			}
			if want := float64(fixtureTime) + tt.delay; state != tt.state || next != want {
				t.Fatalf("state %s, next %.16g, want %s, %.16g", state, next, tt.state, want)
			}
		})
	}
}
