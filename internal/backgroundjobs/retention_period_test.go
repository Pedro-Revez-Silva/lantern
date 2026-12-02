package backgroundjobs

import (
	"fmt"
	"math"
	"testing"
	"time"

	"lantern/internal/store/storetest"
)

func TestJobRetentionMatchesStoredNodeNumberThresholds(t *testing.T) {
	for _, tt := range []struct {
		name       string
		days       any
		keep       any
		remaining  int
		unreadable bool
	}{
		{"zero days", 0, 10, 10, false},
		{"negative days", -1, 10, 10, false},
		{"fractional days", 7.5, 10, 10, false},
		{"fractional keep", 7, 10.5, 10, false},
		{"wrapped integer days", 1000000000000, 10, 14, false},
		{"largest safe integer days", 1<<53 - 1, 10, 14, false},
		{"one beyond safe integer days", 1 << 53, 10, 14, true},
		{"one beyond safe integer keep", 7, 1 << 53, 14, true},
		{"huge real days", 1e308, 10, 14, false},
		{"huge real keep", 7, 1e308, 14, false},
		{"overflowing future cutoff", -1e308, 10, 10, false},
		{"positive infinity days", math.Inf(1), 10, 14, false},
		{"negative infinity days", math.Inf(-1), 10, 10, false},
		{"non-numeric days", "unknown", 10, 14, false},
		{"numeric text days", "0x7", 10, 10, false},
		{"numeric text keep", 7, "0xa", 14, false},
		{"empty days", "", 10, 10, false},
		{"empty keep", 7, "", 14, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			w, db, _ := workerFixture(t, func() time.Time { return time.UnixMilli(fixtureTime) }, nil)
			storetest.Exec(t, db, "INSERT INTO background_jobs (id,kind,target,state,lease_until) VALUES ('ended','library','default','completed',0)")
			storetest.Exec(t, db, "INSERT INTO job_event_retention (id,enabled,state,retention_days,keep_per_job,actor_id,actor_account_id) VALUES (1,1,'on',?,?,'admin','home')", tt.days, tt.keep)
			for i := range 14 {
				storetest.Exec(t, db, "INSERT INTO background_events VALUES (?, 'ended', 'admin', 'started', '', ?)", fmt.Sprintf("event-%02d", i), i)
			}
			more, passError := retentionPass(t.Context(), w.Kernel)
			var remaining int
			if err := db.QueryRow("SELECT COUNT(*) FROM background_events").Scan(&remaining); err != nil {
				t.Fatal(err)
			}
			if more || (passError != nil) != tt.unreadable || remaining != tt.remaining {
				t.Fatalf("remaining %d, want %d as in Node, more %v, pass error %v", remaining, tt.remaining, more, passError)
			}
		})
	}
}

func TestJobRetentionPersistsCutoffAndDeletesOnlyEligibleEvents(t *testing.T) {
	const day = 86400000
	tests := []struct {
		name        string
		days        any
		remaining   int
		cutoffClass string
	}{
		{"cutoff half a millisecond later", 7.0 - 0.5/day, 11, "real"},
		{"cutoff at seven days", 7, 12, "integer"},
		{"cutoff half a millisecond earlier", 7.0 + 0.5/day, 12, "real"},
		{"large negative days", -1e8, 10, "integer"},
		{"negative days overflow", -1e308, 10, "real"},
		{"negative infinite days", math.Inf(-1), 10, "real"},
		{"positive infinite days", math.Inf(1), 13, "real"},
		{"uncoercible days", "bad", 13, "null"},
		{"hexadecimal days", "0x7", 12, "integer"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			w, db, _ := workerFixture(t, func() time.Time { return time.UnixMilli(fixtureTime) }, nil)
			storetest.Exec(t, db, "INSERT INTO background_jobs (id,kind,target,state,lease_until) VALUES ('ended','library','default','completed',0)")
			storetest.Exec(t, db, "INSERT INTO job_event_retention (id,enabled,state,retention_days,keep_per_job,actor_id,actor_account_id) VALUES (1,1,'on',?,10,'admin','home')", tt.days)
			cutoff := fixtureTime - 7*day
			for i, at := range []int64{cutoff - 1, cutoff, cutoff + 1} {
				storetest.Exec(t, db, "INSERT INTO background_events VALUES (?, 'ended', 'admin', 'started', '', ?)", fmt.Sprintf("old-%d", i), at)
			}
			for i := range 10 {
				storetest.Exec(t, db, "INSERT INTO background_events VALUES (?, 'ended', 'admin', 'started', '', ?)", fmt.Sprintf("recent-%d", i), fixtureTime+int64(i))
			}
			if more, err := retentionPass(t.Context(), w.Kernel); more || err != nil {
				t.Fatal(more, err)
			}
			var remaining int
			var cutoffClass string
			if err := db.QueryRow("SELECT (SELECT COUNT(*) FROM background_events), typeof(last_pass_cutoff) FROM job_event_retention").Scan(&remaining, &cutoffClass); err != nil {
				t.Fatal(err)
			}
			if remaining != tt.remaining || cutoffClass != tt.cutoffClass {
				t.Fatalf("remaining %d, cutoff class %s, want %d and %s", remaining, cutoffClass, tt.remaining, tt.cutoffClass)
			}
		})
	}
}
