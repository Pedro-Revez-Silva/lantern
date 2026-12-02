package backgroundjobs

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"log/slog"
	"slices"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

const fixtureTime = int64(1800000000000)

func workerFixture(t *testing.T, clock func() time.Time, handlers map[string]Handler) (*Worker, *sql.DB, *store.Store) {
	t.Helper()
	path := storetest.NewDatabase(t)
	raw := storetest.Raw(t, path)
	storetest.Exec(t, raw, "INSERT INTO accounts (id,username,name,password,is_admin) VALUES ('home','home','Home','',1)")
	storetest.Exec(t, raw, "INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES ('admin','home','Admin','amber',1)")
	db, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	k := api.NewKernel(api.Options{Store: db, Logger: logger, Clock: clock})
	t.Cleanup(k.Close)
	return New(k, logger, handlers), raw, db
}

func configLibrary(t *testing.T, db *sql.DB) {
	t.Helper()
	storetest.Exec(t, db, `INSERT INTO settings VALUES ('automation','{"actorId":"admin","revision":"a","library":true,"libraryMinutes":5}')`)
}

func run(t *testing.T, w *Worker, wantWorked bool) {
	t.Helper()
	if worked, err := w.RunOnce(t.Context()); worked != wantWorked || err != nil {
		t.Fatal(worked, err)
	}
}

type jobState struct {
	state, data string
	attempts    int
	next        int64
}

func readJob(t *testing.T, db *sql.DB) jobState {
	t.Helper()
	var j jobState
	if err := db.QueryRow("SELECT state,data,attempts,next_at FROM background_jobs WHERE kind='library'").Scan(&j.state, &j.data, &j.attempts, &j.next); err != nil {
		t.Fatal(err)
	}
	return j
}

func readEvents(t *testing.T, db *sql.DB) []string {
	t.Helper()
	rows, err := db.Query("SELECT kind FROM background_events ORDER BY rowid")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var result []string
	for rows.Next() {
		var kind string
		if err := rows.Scan(&kind); err != nil {
			t.Fatal(err)
		}
		result = append(result, kind)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return result
}

func TestJobRetriesRetainDataAndWaitWithoutDuplicateEvents(t *testing.T) {
	now := fixtureTime
	clock := func() time.Time { return time.UnixMilli(now) }
	calls := 0
	w, db, _ := workerFixture(t, clock, map[string]Handler{
		"library": {Run: func(ctx context.Context, attempt *Attempt) (Outcome, error) {
			calls++
			switch calls {
			case 1:
				if err := attempt.LinkDownload(ctx, "payload"); err != nil {
					return Outcome{}, err
				}
				return Outcome{}, errors.New("temporary failure")
			case 2:
				return Outcome{}, errors.New("temporary failure")
			default:
				return Outcome{State: "waiting", Message: "Library refreshed", DelayMS: &attempt.Config.LibraryDelayMS}, nil
			}
		}},
	})
	configLibrary(t, db)
	run(t, w, true)
	if got := readJob(t, db); got != (jobState{"retry", `{"downloadId":"payload","failures":1}`, 1, now + 30000}) {
		t.Fatal(got)
	}
	run(t, w, false)
	now += 30000
	run(t, w, true)
	if got := readJob(t, db); got != (jobState{"retry", `{"downloadId":"payload","failures":2}`, 2, now + 60000}) {
		t.Fatal(got)
	}
	now += 60000
	run(t, w, true)
	now += 300000
	run(t, w, true)
	if got := readJob(t, db); got != (jobState{"waiting", `{"downloadId":"payload","failures":0}`, 4, now + 300000}) {
		t.Fatal(got)
	}
	storetest.Exec(t, db, "UPDATE settings SET value=json_set(value,'$.library',json('false')) WHERE key='automation'")
	run(t, w, false)
	if got := readJob(t, db); got.state != "cancelled" || got.attempts != 4 {
		t.Fatal(got)
	}
	if got := readEvents(t, db); !slices.Equal(got, []string{"started", "retry", "started", "started", "waiting", "cancelled"}) {
		t.Fatal(got)
	}
}

func TestShutdownLeavesTheLeaseAndNextKernelRecoversIt(t *testing.T) {
	now := fixtureTime
	clock := func() time.Time { return time.UnixMilli(now) }
	entered, returning := make(chan struct{}), make(chan struct{})
	w, raw, db := workerFixture(t, clock, map[string]Handler{
		"library": {Run: func(ctx context.Context, _ *Attempt) (Outcome, error) {
			close(entered)
			<-ctx.Done()
			close(returning)
			return Outcome{}, ctx.Err()
		}},
	})
	configLibrary(t, raw)
	w.Kernel.Go(func(ctx context.Context) { _, _ = w.RunOnce(ctx) })
	<-entered
	w.Kernel.Close()
	select {
	case <-returning:
	default:
		t.Fatal("closed before the running handler settled")
	}
	if j := readJob(t, raw); j.state != "running" || j.attempts != 1 {
		t.Fatal(j)
	}

	newKernel := api.NewKernel(api.Options{Store: db, Logger: w.Logger, Clock: clock})
	t.Cleanup(newKernel.Close)
	recovered := New(newKernel, w.Logger, map[string]Handler{
		"library": {Run: func(_ context.Context, attempt *Attempt) (Outcome, error) {
			if attempt.PreviousState != "running" {
				t.Fatal(attempt.PreviousState)
			}
			return Outcome{}, api.Fail(409, "Needs review")
		}},
	})
	now += leaseDuration.Milliseconds() - 1
	run(t, recovered, false)
	now++
	run(t, recovered, true)
	if j := readJob(t, raw); j.state != "review" || j.attempts != 2 || j.next != now+30000 {
		t.Fatal(j)
	}
	if got := readEvents(t, raw); !slices.Equal(got, []string{"started", "recovered", "review"}) {
		t.Fatal(got)
	}
}

func TestExpiredLeaseRefusesHandlerPublicationAndOutcome(t *testing.T) {
	now := fixtureTime
	clock := func() time.Time { return time.UnixMilli(now) }
	var raw *sql.DB
	w, raw, _ := workerFixture(t, clock, map[string]Handler{
		"library": {Run: func(ctx context.Context, attempt *Attempt) (Outcome, error) {
			storetest.Exec(t, raw, "UPDATE background_jobs SET owner='other' WHERE id=?", attempt.ID)
			err := attempt.Write(ctx, func(b *api.Background) error {
				t.Error("a replaced owner reached its mutation")
				return nil
			})
			return Outcome{}, err
		}},
	})
	configLibrary(t, raw)
	var observed string
	w.Observe = func(string, bool) func(string) { return func(state string) { observed = state } }
	run(t, w, true)
	if got := readJob(t, raw); got.state != "running" || got.data != "{}" || observed != "lost" {
		t.Fatal(got, observed)
	}
}

func TestReviewOutcomeRetainsNodeNextCheckTime(t *testing.T) {
	w, db, _ := workerFixture(t, func() time.Time { return time.UnixMilli(fixtureTime) }, map[string]Handler{
		"library": {Run: func(context.Context, *Attempt) (Outcome, error) {
			return Outcome{}, api.Fail(400, "Configure LANTERN_LIBRARIES or LANTERN_MEDIA_ROOT before scanning your library.")
		}},
	})
	configLibrary(t, db)
	run(t, w, true)
	got := readJob(t, db)
	want := jobState{"review", `{"failures":0}`, 1, fixtureTime + 30*time.Second.Milliseconds()}
	if got != want {
		t.Fatalf("row = %+v, want Node's row %+v", got, want)
	}
}
