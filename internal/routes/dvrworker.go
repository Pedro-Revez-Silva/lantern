package routes

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"sync"
	"time"

	"lantern/internal/api"
	"lantern/internal/media"
)

const (
	captureRetryMillis = 5000
	captureMaxWorkers  = 16
)

type captureWorker struct {
	kernel  *api.Kernel
	live    *liveRoutes
	archive media.ArchiveWriter
	serial  sync.Mutex
	tail    <-chan struct{}
	mu      sync.Mutex
	running map[string]context.CancelFunc
	wake    chan struct{}
}

func newCaptureWorker(kernel *api.Kernel, live *liveRoutes) *captureWorker {
	return &captureWorker{
		kernel: kernel, live: live, running: map[string]context.CancelFunc{}, wake: make(chan struct{}, 1),
	}
}

func (w *captureWorker) Wake() {
	select {
	case w.wake <- struct{}{}:
	default:
	}
}

func (w *captureWorker) Interrupt(recording string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if cancel := w.running[recording]; cancel != nil {
		cancel()
	}
}

func (w *captureWorker) Run(ctx context.Context) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	w.Wake()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		case <-w.wake:
		}
		_ = w.live.checkTunerPolicyActor(ctx, w.kernel)
		if err := w.expireWindows(ctx); err != nil {
			continue
		}
		for ctx.Err() == nil {
			started, err := w.Dispatch(ctx, "")
			if err != nil || !started {
				break
			}
		}
	}
}

func (w *captureWorker) Recover(ctx context.Context) error {
	w.serial.Lock()
	defer w.serial.Unlock()
	if err := w.live.checkOwner(); err != nil {
		return err
	}
	w.mu.Lock()
	active := len(w.running) != 0
	w.mu.Unlock()
	if active {
		return errors.New("cannot recover DVR leases while capture is active")
	}
	return w.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		if err := w.live.checkOwner(); err != nil {
			return err
		}
		_, err := b.Exec("UPDATE dvr_recordings SET lease_until=0 WHERE state='recording' AND lease_until<>0")
		return err
	})
}

const captureDue = `starts_at<=? AND ends_at>? AND retry_at<=? AND
	(state='scheduled' OR (state='recording' AND lease_until<?))`

func (w *captureWorker) Dispatch(ctx context.Context, recording string) (bool, error) {
	w.serial.Lock()
	defer w.serial.Unlock()
	if !w.live.env.recordsConfig {
		return false, nil
	}
	if err := w.live.checkOwner(); err != nil {
		return false, err
	}
	w.mu.Lock()
	available := len(w.running) < captureMaxWorkers
	w.mu.Unlock()
	if !available {
		return false, nil
	}
	run := captureRun{kernel: w.kernel, live: w.live, archive: &w.archive, token: newID(), run: newID()}
	err := w.kernel.BackgroundRead(ctx, func(b *api.Background) error {
		now := b.Now()
		return b.QueryRow(`SELECT id,channel_id,starts_at,ends_at,source_key FROM dvr_recordings
			WHERE (?='' OR id=?) AND `+captureDue+`
			ORDER BY priority DESC,starts_at,created_at,id LIMIT 1`,
			recording, recording, now, now, now, now).
			Scan(&run.recording, &run.channel, &run.starts, &run.ends, &run.binding)
	})
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	w.mu.Lock()
	active := w.running[run.recording] != nil
	w.mu.Unlock()
	if active {
		return false, nil
	}
	claim, err := w.kernel.AcquireIOClaim(ctx, "capture", []api.ClaimResource{api.RecordingScope(run.recording)})
	if err != nil {
		var refusal *api.Error
		if !errors.As(err, &refusal) || refusal.Status != 409 {
			return false, err
		}
		return false, w.deferForMaintenance(ctx, run.recording)
	}
	run.media = claim
	started, err := w.claim(ctx, &run)
	if err != nil || !started {
		claim.Release()
		return false, err
	}
	run.after, run.admitted = w.tail, make(chan struct{})
	w.tail = run.admitted
	work, cancel := context.WithCancel(w.kernel.Context())
	w.mu.Lock()
	w.running[run.recording] = cancel
	w.mu.Unlock()
	if !w.kernel.Go(func(context.Context) { w.capture(work, cancel, &run) }) {
		close(run.admitted)
		w.remove(run.recording, cancel)
		claim.Release()
		return false, context.Canceled
	}
	return true, nil
}

func (w *captureWorker) deferForMaintenance(ctx context.Context, recording string) error {
	return w.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		if err := w.live.checkOwner(); err != nil {
			return err
		}
		now := b.Now()
		_, err := b.Exec(`UPDATE dvr_recordings SET retry_at=?,message='Media maintenance is using this recording. Capture will retry.'
			WHERE id=? AND `+captureDue, now+captureRetryMillis, recording, now, now, now, now)
		return err
	})
}

func (w *captureWorker) claim(ctx context.Context, run *captureRun) (bool, error) {
	var started bool
	err := w.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		if err := w.live.checkOwner(); err != nil {
			return err
		}
		if err := run.media.CheckBackground(b); err != nil {
			return err
		}
		now := b.Now()
		var state string
		err := b.QueryRow(`SELECT state FROM dvr_recordings WHERE id=? AND channel_id=? AND starts_at=?
			AND ends_at=? AND source_key=? AND `+captureDue, run.recording,
			run.channel, run.starts, run.ends, run.binding, now, now, now, now).Scan(&state)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		unproven, err := captureHasEpisodeIdentity(b, run.recording)
		if err != nil {
			return err
		}
		if unproven {
			return api.ErrUnproven
		}
		_, err = b.Exec(`UPDATE dvr_recordings SET state='recording',message='',lease_owner=?,lease_until=?,updated_at=?
			WHERE id=?`, run.token, now+api.ClaimLeaseMs, now, run.recording)
		if err != nil {
			return err
		}
		message := "Capture started."
		if state == "recording" {
			message = "Recovered an expired recording lease; a discontinuity may remain."
		}
		started = true
		return captureEvent(b, run.recording, "started", message)
	})
	return started && err == nil, err
}

func captureEvent(b *api.Background, recording, kind, message string) error {
	_, err := b.Exec("INSERT INTO dvr_events VALUES (?,?,?,?,?)", newID(), recording, kind, message, b.Now())
	return err
}

func (w *captureWorker) expireWindows(ctx context.Context) error {
	if err := w.live.checkOwner(); err != nil {
		return err
	}
	var expired []media.Row
	err := w.kernel.BackgroundRead(ctx, func(b *api.Background) error {
		var err error
		expired, err = scanRows(b, `SELECT id FROM dvr_recordings WHERE state IN ('scheduled','recording')
			AND ends_at+8000<? AND (state<>'recording' OR lease_until<?) ORDER BY ends_at,id LIMIT 64`, b.Now(), b.Now())
		return err
	})
	if err != nil {
		return err
	}
	for _, row := range expired {
		id, ok := row["id"].Text()
		if !ok {
			return api.ErrUnproven
		}
		err := w.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
			if err := w.live.checkOwner(); err != nil {
				return err
			}
			now := b.Now()
			result, err := b.Exec(`UPDATE dvr_recordings SET state=CASE WHEN EXISTS(
				SELECT 1 FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=?
				) THEN 'partial' ELSE 'failed' END,message='The recording window ended before capture could finish.',
				lease_owner=NULL,lease_until=0,updated_at=? WHERE id=? AND state IN ('scheduled','recording')
				AND ends_at+8000<? AND (state<>'recording' OR lease_until<?)`, id, now, id, now, now)
			if err != nil {
				return err
			}
			n, err := result.RowsAffected()
			if err != nil || n == 0 {
				return err
			}
			return captureEvent(b, id, "missed", "The recording window ended. Existing media is retained.")
		})
		if err != nil {
			return err
		}
	}
	return nil
}

func (w *captureWorker) remove(recording string, cancel context.CancelFunc) {
	cancel()
	w.mu.Lock()
	defer w.mu.Unlock()
	delete(w.running, recording)
}

func (w *captureWorker) capture(ctx context.Context, cancel context.CancelFunc, run *captureRun) {
	defer func() {
		run.media.Release()
		w.remove(run.recording, cancel)
		w.Wake()
	}()
	stopClaim := context.AfterFunc(run.media.Context(), cancel)
	defer stopClaim()
	heartbeat, stopHeartbeat := context.WithCancel(ctx)
	done := make(chan struct{})
	var heartbeatErr error
	if !w.kernel.Go(func(context.Context) {
		defer close(done)
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-heartbeat.Done():
				return
			case <-ticker.C:
				if err := run.renew(heartbeat); err != nil {
					if heartbeat.Err() == nil {
						heartbeatErr = err
						cancel()
					}
					return
				}
			}
		}
	}) {
		close(done)
	}
	window := time.Duration(max(0, run.ends+8000-w.kernel.Now())) * time.Millisecond
	capture, stopCapture := context.WithTimeout(ctx, window)
	err := run.capture(capture)
	if capture.Err() == context.DeadlineExceeded && ctx.Err() == nil && captureCancelled(err) {
		err = nil
	}
	stopCapture()
	stopHeartbeat()
	<-done
	if heartbeatErr != nil {
		err = heartbeatErr
	}
	final, stop := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer stop()
	if w.kernel.Context().Err() != nil {
		_ = run.relinquish(final)
		return
	}
	_ = run.finish(final, err, ctx.Err() != nil)
}

func captureCancelled(err error) bool {
	var refusal *api.Error
	return errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) ||
		errors.As(err, &refusal) && refusal.Status == 499
}

func (r *captureRun) renew(ctx context.Context) error {
	return r.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		if err := r.live.checkOwner(); err != nil {
			return err
		}
		if _, err := r.owner(b); err != nil {
			return err
		}
		_, err := b.Exec("UPDATE dvr_recordings SET lease_until=? WHERE id=? AND lease_owner=? AND state='recording'",
			b.Now()+api.ClaimLeaseMs, r.recording, r.token)
		return err
	})
}

func (r *captureRun) relinquish(ctx context.Context) error {
	return r.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		if err := r.live.checkOwner(); err != nil {
			return err
		}
		_, err := b.Exec("UPDATE dvr_recordings SET lease_until=0 WHERE id=? AND lease_owner=? AND state='recording'",
			r.recording, r.token)
		return err
	})
}

type captureOutcome struct {
	state   string
	message string
	retry   int64
}

func captureResult(err error, interrupted, mediaExists bool, now, ends int64) captureOutcome {
	if err == nil {
		switch {
		case !mediaExists:
			return captureOutcome{state: "failed", message: "No usable media was captured."}
		case now < ends-2000:
			return captureOutcome{state: "partial", message: "The source ended early. Captured media is retained."}
		default:
			return captureOutcome{state: "complete", message: "Recording finished."}
		}
	}
	refusal := &api.Error{Status: 502, Message: "Recording could not continue. Existing media is preserved."}
	var known *api.Error
	if errors.As(err, &known) {
		refusal = known
	}
	out := captureOutcome{message: refusal.Message}
	switch {
	case refusal.Status == 409 && strings.Contains(refusal.Message, "tuners") ||
		refusal.Status == 503 && strings.Contains(refusal.Message, "stopping") || refusal.Status == 409 && strings.Contains(refusal.Message, "stopping"):
		if now < ends {
			out.state, out.retry = "scheduled", now+captureRetryMillis
			return out
		}
	}
	switch {
	case mediaExists:
		out.state = "partial"
	case refusal.Status == 403:
		out.state = "blocked"
	case interrupted:
		out.state = "scheduled"
	default:
		out.state = "failed"
	}
	return out
}

func (r *captureRun) finish(ctx context.Context, reason error, interrupted bool) error {
	return r.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		if err := r.live.checkOwner(); err != nil {
			return err
		}
		var ends int64
		var hasMedia bool
		err := b.QueryRow(`SELECT ends_at,EXISTS(SELECT 1 FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=dvr_recordings.id)
			FROM dvr_recordings WHERE id=? AND state='recording' AND lease_owner=? AND lease_until>=?`,
			r.recording, r.token, b.Now()).Scan(&ends, &hasMedia)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		out := captureResult(reason, interrupted, hasMedia, b.Now(), ends)
		if reason == nil {
			_, err = b.Exec(`UPDATE dvr_recordings SET state=?,message=?,lease_owner=NULL,lease_until=0,updated_at=? WHERE id=?`,
				out.state, out.message, b.Now(), r.recording)
		} else {
			_, err = b.Exec(`UPDATE dvr_recordings SET state=?,message=?,retry_at=?,lease_owner=NULL,lease_until=0,updated_at=? WHERE id=?`,
				out.state, out.message, out.retry, b.Now(), r.recording)
		}
		if err != nil {
			return err
		}
		return captureEvent(b, r.recording, out.state, out.message)
	})
}
