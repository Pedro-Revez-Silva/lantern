package routes

import (
	"context"
	"errors"
	"sort"
	"sync"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/backgroundjobs"
	"lantern/internal/store/storetest"
)

func TestBackgroundWorkSharesTheWriteQueueWithRequests(t *testing.T) {
	f := newFixture(t)
	storetest.Exec(t, f.raw, `INSERT INTO settings VALUES ('automation','{"actorId":"owner","revision":"a","library":true}')`)
	started := make(chan struct{})
	stop := make(chan struct{})
	task := make(chan error, 1)
	w := backgroundjobs.New(f.kernel, nil, map[string]backgroundjobs.Handler{
		"library": {Run: func(ctx context.Context, attempt *backgroundjobs.Attempt) (backgroundjobs.Outcome, error) {
			close(started)
			for {
				select {
				case <-stop:
					return backgroundjobs.Outcome{State: "waiting", Message: "Test job completed"}, nil
				case <-ctx.Done():
					return backgroundjobs.Outcome{}, ctx.Err()
				default:
				}
				if err := attempt.Write(ctx, func(b *api.Background) error {
					_, err := b.Exec(`INSERT INTO settings VALUES ('fairness-fixture','1') ON CONFLICT(key)
						DO UPDATE SET value = value + 1`)
					return err
				}); err != nil {
					return backgroundjobs.Outcome{}, err
				}
			}
		}},
	})
	const writers, writes = 12, 8
	measure := func(name string) {
		t.Helper()
		durations := make([]time.Duration, writers*writes)
		errs := make(chan string, len(durations))
		var clients sync.WaitGroup
		for worker := range writers {
			clients.Go(func() {
				for step := range writes {
					start := time.Now()
					status, body := f.send("POST", "/api/preferences", ownerToken, "{}")
					durations[worker*writes+step] = time.Since(start)
					if status != 200 {
						errs <- body
					}
				}
			})
		}
		clients.Wait()
		close(errs)
		if len(errs) > 0 {
			t.Errorf("%s: %d write errors, first %s", name, len(errs), <-errs)
		}
		sort.Slice(durations, func(i, j int) bool { return durations[i] < durations[j] })
		t.Logf("%s: %d request writes, p50 %s, p95 %s, max %s", name, len(durations),
			durations[(len(durations)+1)/2-1], durations[(95*len(durations)+99)/100-1], durations[len(durations)-1])
	}
	measure("requests alone")
	if !f.kernel.Go(func(ctx context.Context) {
		worked, err := w.RunOnce(ctx)
		if !worked && err == nil {
			err = errors.New("queue did not claim the long job")
		}
		task <- err
	}) {
		t.Fatal("kernel refused job task")
	}
	select {
	case <-started:
	case err := <-task:
		t.Fatalf("job stopped before running: %v", err)
	case <-t.Context().Done():
		t.Fatal(t.Context().Err())
	}
	measure("requests during the long job")
	select {
	case err := <-task:
		t.Fatalf("requests did not finish before the job: %v", err)
	default:
	}
	close(stop)
	if err := <-task; err != nil {
		t.Fatal(err)
	}
	var commits int
	if err := f.raw.QueryRow("SELECT value FROM settings WHERE key='fairness-fixture'").Scan(&commits); err != nil || commits < 2 {
		t.Fatal(commits, err)
	}
	t.Logf("job committed %d short durable mutations while request writers ran", commits)
}
