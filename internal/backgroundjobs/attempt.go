package backgroundjobs

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"sync"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
)

const (
	cancelledMessage  = "Background work was cancelled or its lease expired."
	initialRetryDelay = 30 * time.Second
)

type Attempt struct {
	Job
	worker *Worker
}

func (a *Attempt) Check(ctx context.Context) error {
	return a.worker.Kernel.BackgroundRead(ctx, a.check)
}

func (a *Attempt) CheckIn(b *api.Background) error {
	return a.check(b)
}

func (a *Attempt) Write(ctx context.Context, work func(*api.Background) error) error {
	return a.worker.Kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		if err := a.check(b); err != nil {
			return err
		}
		return work(b)
	})
}

func (a *Attempt) LinkDownload(ctx context.Context, downloadID string) error {
	return a.Write(ctx, func(b *api.Background) error {
		a.Data.Set("downloadId", downloadID)
		body, err := a.encodeData()
		if err != nil {
			return err
		}
		_, err = b.Exec("UPDATE background_jobs SET data=? WHERE id=?", string(body), a.ID)
		return err
	})
}

func (a *Attempt) WriteDownloadLink(w *api.Writing, downloadID string) error {
	data := jsjson.NewObject()
	jsjson.Spread(data, a.Data)
	data.Set("downloadId", downloadID)
	body, err := jsjson.Marshal(data)
	if err != nil {
		return err
	}
	result, err := w.Exec("UPDATE background_jobs SET data=? WHERE "+activeLease, string(body), a.ID, a.Owner, w.Now())
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err == nil && n == 0 {
		err = api.Fail(499, cancelledMessage)
	}
	return err
}

func (a *Attempt) encodeData() ([]byte, error) {
	if a.legacyArray != nil {
		return jsjson.Marshal(a.legacyArray)
	}
	return jsjson.Marshal(a.Data)
}

const activeLease = "id=? AND owner=? AND state='running' AND lease_until>?"

func (a *Attempt) check(b *api.Background) error {
	now := b.Now()
	var lease bool
	err := b.QueryRow("SELECT EXISTS(SELECT 1 FROM background_jobs WHERE "+activeLease+")", a.ID, a.Owner, now).Scan(&lease)
	if err != nil {
		return err
	}
	if !lease {
		return api.Fail(499, cancelledMessage)
	}
	current, err := ReadConfig(b)
	if err != nil {
		return err
	}
	if !current.Enabled(a.Kind) || current.Revision != a.Config.Revision {
		return api.Fail(499, "Automation configuration changed.")
	}
	handler := a.worker.Handlers[a.Kind]
	if handler.CheckBeforeActor != nil {
		if err := handler.CheckBeforeActor(b, a.Job); err != nil {
			return err
		}
	}
	var row api.ProfileRow
	err = b.QueryRow("SELECT "+api.ProfileColumns+" FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?", current.ActorID).Scan(row.Targets()...)
	if errors.Is(err, sql.ErrNoRows) {
		return api.Fail(403, "The administrator who enabled automation is no longer available.")
	}
	if err != nil {
		return err
	}
	actor := row.DTO()
	scope := b.As(actor)
	if err := scope.RequireAcquisitionAdministrator(); err != nil {
		return err
	}
	if a.TitleID != nil {
		if _, err := scope.TitleRow(*a.TitleID); err != nil {
			return err
		}
	}
	if handler.Check != nil {
		return handler.Check(b, a.Job, actor)
	}
	return nil
}

func (a *Attempt) renew(ctx context.Context) (bool, error) {
	var renewed bool
	err := a.worker.Kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		now := b.Now()
		result, err := b.Exec("UPDATE background_jobs SET lease_until=? WHERE "+activeLease,
			now+leaseDuration.Milliseconds(), a.ID, a.Owner, now)
		if err != nil {
			return err
		}
		changes, err := result.RowsAffected()
		renewed = changes != 0
		return err
	})
	return renewed, err
}

func (a *Attempt) heartbeat(ctx context.Context, cancel context.CancelFunc) {
	ticker := time.NewTicker(heartbeat)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		renewed, err := a.renew(ctx)
		if err != nil {
			if ctx.Err() == nil {
				a.worker.Logger.Error("Lantern background heartbeat failed", "error_type", fmt.Sprintf("%T", err))
			}
			continue
		}
		if !renewed {
			cancel()
			return
		}
	}
}

type completion struct {
	state, message, observed string
	delayMS                  float64
	failures                 float64
}

func (a *Attempt) completion(outcome Outcome, err error, interrupted bool) completion {
	if interrupted {
		return completion{state: "queued", message: "Configuration changed or work was interrupted.", observed: "interrupted"}
	}
	if err == nil {
		delay := a.Config.SearchDelayMS
		if outcome.DelayMS != nil {
			delay = *outcome.DelayMS
		}
		return completion{state: outcome.State, message: outcome.Message, observed: outcome.State, delayMS: delay}
	}
	var known *api.Error
	if errors.As(err, &known) {
		switch known.Status {
		case 499:
			return completion{state: "queued", message: "Configuration changed or work was interrupted.", observed: "interrupted"}
		case 400, 403, 404, 409:
			return completion{state: "review", message: known.Message, observed: "review", delayMS: float64(initialRetryDelay.Milliseconds())}
		}
	}
	failures, _ := a.Data.Get("failures")
	n := api.Number(failures)
	if math.IsNaN(n) {
		n = 0
	}
	n++
	backoff := float64(initialRetryDelay.Milliseconds()) * math.Pow(2, min(7, max(0, n-1)))
	return completion{
		state: "retry", observed: "retry", failures: n,
		message: "The service could not complete this job. Last known state is retained; retry is scheduled.",
		delayMS: min(3600000, backoff),
	}
}

func (a *Attempt) finish(ctx context.Context, result completion, workError error) (string, error) {
	observed := "lost"
	a.Data.Set("failures", result.failures)
	data, err := a.encodeData()
	if err != nil {
		return observed, err
	}
	err = a.worker.Kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		now := b.Now()
		updated, err := b.Exec(`UPDATE background_jobs SET state=?,message=?,next_at=?,owner=NULL,lease_until=0,updated_at=?,data=?
			WHERE `+activeLease, result.state, messageText(result.message), float64(now)+result.delayMS, now,
			string(data), a.ID, a.Owner, now)
		if err != nil {
			return err
		}
		changes, err := updated.RowsAffected()
		if err != nil || changes == 0 {
			return err
		}
		if result.state == "review" && workError != nil {
			if review := a.worker.Handlers[a.Kind].OnReview; review != nil {
				if err := review(b, a.Job, workError); err != nil {
					return err
				}
			}
		}
		if result.state != a.PreviousState || result.message != a.PreviousMessage {
			current, err := ReadConfig(b)
			if err != nil {
				return err
			}
			if err := addEvent(b, a.ID, result.state, result.message, now, current); err != nil {
				return err
			}
		}
		observed = result.observed
		return nil
	})
	if err != nil {
		return "lost", err
	}
	return observed, nil
}

func (w *Worker) RunOnce(ctx context.Context) (bool, error) {
	w.serial.Lock()
	defer w.serial.Unlock()
	if err := ctx.Err(); err != nil {
		return false, err
	}
	job, setAside, err := w.claim(ctx)
	if err != nil {
		return false, err
	}
	if job == nil {
		return setAside, nil
	}
	a := &Attempt{Job: *job, worker: w}
	observed := "lost"
	if w.Observe != nil {
		end := w.Observe(a.Kind, a.PreviousState == "running")
		defer func() { end(observed) }()
	}
	work, cancel := context.WithCancel(ctx)
	heartbeatCtx, stopHeartbeat := context.WithCancel(work)
	var pending sync.WaitGroup
	defer cancel()
	pending.Go(func() { a.heartbeat(heartbeatCtx, cancel) })
	defer func() {
		stopHeartbeat()
		pending.Wait()
	}()
	w.active.Lock()
	w.interrupt = cancel
	w.active.Unlock()

	var outcome Outcome
	if err = a.Check(work); err == nil {
		outcome, err = w.Handlers[a.Kind].Run(work, a)
	}
	if err == nil && a.Kind == "iptv" {
		for _, name := range []string{"dvr-rules", "dvr-episode-rules"} {
			if wake := w.Timers[name].Wake; wake != nil {
				wake()
			}
		}
	}
	stopHeartbeat()
	pending.Wait()
	w.active.Lock()
	w.interrupt = nil
	interrupted := work.Err() != nil
	w.active.Unlock()
	if ctx.Err() != nil || w.Kernel.Context().Err() != nil {
		return true, nil
	}
	completed := a.completion(outcome, err, interrupted)
	if math.IsNaN(completed.delayMS) && err == nil {
		err = errors.New("background job has an unreadable schedule")
		a.Data.Set("failures", float64(0))
		completed = a.completion(outcome, err, interrupted)
	}
	observed, err = a.finish(ctx, completed, err)
	return true, err
}
