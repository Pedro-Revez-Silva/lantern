package backgroundjobs

import (
	"bytes"
	"context"
	"log/slog"
	"strings"
	"testing"
	"time"

	"lantern/internal/store/storetest"
)

func TestLateUnsupportedJobsRemainUnchangedWhileNativeWorkContinues(t *testing.T) {
	w, db, _ := workerFixture(t, func() time.Time { return time.UnixMilli(fixtureTime) }, map[string]Handler{
		"library": {Run: func(context.Context, *Attempt) (Outcome, error) {
			return Outcome{State: "waiting", Message: "ready"}, nil
		}},
		"iptv": {Run: func(context.Context, *Attempt) (Outcome, error) {
			t.Error("disabled IPTV handler was called")
			return Outcome{}, nil
		}},
	})
	w.Timers = map[string]Timer{"job-event-retention": {Run: func(context.Context) {}}}
	var log bytes.Buffer
	w.Logger = slog.New(slog.NewTextHandler(&log, nil))
	if err := w.Validate(t.Context()); err != nil {
		t.Fatal(err)
	}
	for i, state := range []string{"queued", "waiting", "retry", "running", "review"} {
		for _, kind := range []string{"acquire", "upgrade"} {
			storetest.Exec(t, db, `INSERT INTO background_jobs
				(id,kind,target,state,next_at,lease_until,owner,data,attempts,updated_at)
				VALUES (?,?,?,?,0,?,'previous-owner','{"downloadId":"fixture"}',1,0)`,
				kind+state, kind, kind+state, state, fixtureTime+int64(i))
		}
	}
	storetest.Exec(t, db, "INSERT INTO background_jobs (id,kind,target) VALUES ('foreign','foreign-fixture','target-fixture')")
	configLibrary(t, db)
	storetest.Exec(t, db, "UPDATE settings SET value=json_set(value, '$.acquisition',json('true')) WHERE key='automation'")
	run(t, w, true)
	run(t, w, false)
	if got := readJob(t, db); got.state != "waiting" || got.attempts != 1 {
		t.Fatal(got)
	}
	var untouched, events int
	if err := db.QueryRow(`SELECT COUNT(*) FROM background_jobs WHERE kind IN ('acquire','upgrade') AND
		id=kind||state AND owner='previous-owner' AND data='{"downloadId":"fixture"}' AND
		attempts=1 AND updated_at=0 AND next_at=0 AND lease_until>=?`, fixtureTime).Scan(&untouched); err != nil || untouched != 10 {
		t.Fatal(untouched, err)
	}
	if err := db.QueryRow("SELECT COUNT(*) FROM background_events WHERE job_id IN (SELECT id FROM background_jobs WHERE kind<>'library')").Scan(&events); err != nil || events != 0 {
		t.Fatal(events, err)
	}
	diagnostic := log.String()
	for _, want := range []string{"settings.automation.acquisition", "acquire", "upgrade", "running", "review", "unknown"} {
		if !strings.Contains(diagnostic, want) {
			t.Fatalf("diagnostic lacks %q: %s", want, diagnostic)
		}
	}
	if strings.Contains(diagnostic, "fixture") || strings.Count(diagnostic, "level=WARN") != 1 {
		t.Fatal(diagnostic)
	}
}

func TestRuntimeReportsRestoredAcquisitionSettingsWithoutJobs(t *testing.T) {
	w, db, _ := workerFixture(t, time.Now, nil)
	var log bytes.Buffer
	w.Logger = slog.New(slog.NewTextHandler(&log, nil))
	storetest.Exec(t, db, `INSERT INTO settings (key,value) VALUES ('automation','{"acquisition":true}')`)
	run(t, w, false)
	if !strings.Contains(log.String(), "settings.automation.acquisition") {
		t.Fatal(log.String())
	}
	storetest.Exec(t, db, "DELETE FROM settings WHERE key='automation'")
	run(t, w, false)
	storetest.Exec(t, db, `INSERT INTO settings (key,value) VALUES ('automation','{"acquisition":true}')`)
	run(t, w, false)
	if got := strings.Count(log.String(), "level=WARN"); got != 2 {
		t.Fatal(log.String())
	}
}

func TestRuntimeReportsRestoredDownloadRoute(t *testing.T) {
	w, db, _ := workerFixture(t, time.Now, nil)
	var log bytes.Buffer
	w.Logger = slog.New(slog.NewTextHandler(&log, nil))
	storetest.Exec(t, db, "CREATE TABLE arr_routes (kind TEXT, tier TEXT, target_id TEXT)")
	storetest.Exec(t, db, "INSERT INTO arr_routes VALUES ('movie','standard','private-target')")
	run(t, w, false)
	if !strings.Contains(log.String(), "downloading is configured in arr_routes") || strings.Contains(log.String(), "private-target") {
		t.Fatal(log.String())
	}
}
