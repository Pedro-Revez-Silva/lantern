package backgroundjobs

import (
	"fmt"
	"testing"
	"time"

	"lantern/internal/store/storetest"
)

func TestRetentionProtectsLiveJobsAndLatestEvents(t *testing.T) {
	w, db, _ := workerFixture(t, func() time.Time { return time.UnixMilli(fixtureTime) }, nil)
	storetest.Exec(t, db, `INSERT INTO background_jobs (id,kind,target,state,lease_until)
		VALUES ('ended','library','default','completed',0), ('busy','iptv','default','running',?)`, fixtureTime+1)
	storetest.Exec(t, db, `INSERT INTO job_event_retention (id,enabled,state,retention_days,keep_per_job,actor_id,actor_account_id)
		VALUES (1,1,'on',7,10,'admin','home')`)
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"ended", "busy"} {
		for n := range 14 {
			if _, err := tx.Exec("INSERT INTO background_events VALUES (?,?,'admin','started','',?)", fmt.Sprintf("%s-%02d", id, n), id, n); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if more, err := retentionPass(t.Context(), w.Kernel); more || err != nil {
		t.Fatal(more, err)
	}
	var ended, busy int
	if err := db.QueryRow(`SELECT SUM(job_id='ended'),SUM(job_id='busy') FROM background_events`).Scan(&ended, &busy); err != nil || ended != 10 || busy != 14 {
		t.Fatal(ended, busy, err)
	}
	storetest.Exec(t, db, "UPDATE accounts SET is_admin=0 WHERE id='home'")
	if more, err := retentionPass(t.Context(), w.Kernel); more || err != nil {
		t.Fatal(more, err)
	}
	var state string
	if err := db.QueryRow("SELECT state FROM job_event_retention").Scan(&state); err != nil || state != "paused" {
		t.Fatal(state, err)
	}
}
