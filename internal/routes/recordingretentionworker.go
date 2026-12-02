package routes

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"slices"
	"time"

	"lantern/internal/api"
	"lantern/internal/backgroundjobs"
	"lantern/internal/media"
)

const retentionLeaseMs = 60000

var errRetentionLease = errors.New("Recording retention lost its worker lease. Nothing further is applied.")
var errRetentionSuperseded = errors.New("recording retention policy was superseded")

func retentionPoll(next any, now int64) (bool, time.Duration) {
	ms := api.Number(next) - float64(now)
	if math.IsNaN(ms) {
		return false, time.Millisecond
	}
	return ms <= 0, time.Duration(min(float64(time.Hour.Milliseconds()), max(1000, ms))) * time.Millisecond
}

func retentionCursorIndex(value any, length int) (int, error) {
	if api.Number(value) >= float64(length) {
		return length, nil
	}
	index, valid := cleanupRevision(value)
	if !valid {
		return 0, api.ErrUnproven
	}
	return int(index), nil
}

func (s *Services) RecordingRetentionTimer(k *api.Kernel, logger *slog.Logger) backgroundjobs.Timer {
	c := &s.cleanup
	return backgroundjobs.Timer{
		Wake: c.wakeRetention,
		Run:  func(ctx context.Context) { c.recordingRetentionLoop(ctx, k, logger) },
	}
}

func (c *recordingCleanup) wakeRetention() {
	select {
	case c.retentionWake <- struct{}{}:
	default:
	}
}

func (c *recordingCleanup) recordingRetentionLoop(ctx context.Context, k *api.Kernel, logger *slog.Logger) {
	timer := time.NewTimer(time.Minute)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-c.retentionWake:
			timer.Stop()
			timer.Reset(time.Second)
			continue
		case <-timer.C:
		}
		delay, err := c.checkRetentionDue(ctx, k)
		if err != nil && ctx.Err() == nil {
			logger.Error("Lantern recording retention check failed", "error_type", fmt.Sprintf("%T", err))
		}
		timer.Reset(delay)
	}
}

func (c *recordingCleanup) checkRetentionDue(ctx context.Context, k *api.Kernel) (time.Duration, error) {
	delay := time.Hour
	var due bool
	read := func(b *api.Background) error {
		policy, err := retentionStoredPolicy(b)
		if err != nil {
			return err
		}
		if policy.State != "active" {
			due, delay = false, time.Hour
			return nil
		}
		row, err := retentionWorkerRow(b)
		if err != nil {
			return err
		}
		due, delay = retentionPoll(row["next_pass_at"].JS(), b.Now())
		return nil
	}
	if err := k.BackgroundRead(ctx, read); err != nil || !due {
		return delay, err
	}
	if _, err := c.runRetentionPass(ctx, k); err != nil {
		return time.Hour, err
	}
	err := k.BackgroundRead(ctx, read)
	return delay, err
}

type retentionWorkerRun struct {
	Owner, PassID, ProposalID string
	Policy                    recordingRetentionPolicy
	Cursor                    retentionWorkerCursor
	Counts                    retentionCountsResult
}

type retentionWorkerCursor struct {
	Revision   int64
	OwnerIndex int
	After      string
}

type retentionCountsResult struct {
	Outcome                             string
	Examined, Proposed, Hidden, Refused int
}

func retentionWorkerRow(q recordingQueries) (media.Row, error) {
	row, err := firstRow(q, "SELECT * FROM recording_retention_worker WHERE id='recordings'")
	if err == nil && row == nil {
		err = api.Fail(503, "Recording retention worker state is unavailable.")
	}
	return row, err
}

func retentionCheckLease(b *api.Background, owner string) error {
	row, err := retentionWorkerRow(b)
	if err != nil {
		return err
	}
	if scanText(row, "lease_owner") != owner || api.Number(row["lease_until"].JS()) <= float64(b.Now()) {
		return errRetentionLease
	}
	return nil
}

func retentionTakeLease(ctx context.Context, k *api.Kernel, owner string) (bool, error) {
	var acquired bool
	err := k.BackgroundWrite(ctx, func(b *api.Background) error {
		out, err := b.Exec(`UPDATE recording_retention_worker SET lease_owner=?,lease_until=? WHERE id='recordings'
			AND (lease_owner IS NULL OR lease_until<=?)`, owner, b.Now()+retentionLeaseMs, b.Now())
		if err != nil {
			return err
		}
		changed, err := out.RowsAffected()
		acquired = changed == 1
		return err
	})
	return acquired, err
}

func retentionReleaseLease(ctx context.Context, k *api.Kernel, owner string) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	_ = k.BackgroundWrite(ctx, func(b *api.Background) error {
		_, err := b.Exec("UPDATE recording_retention_worker SET lease_owner=NULL,lease_until=0 WHERE id='recordings' AND lease_owner=?", owner)
		return err
	})
}

func (c *recordingCleanup) retentionCheckOwner(b *api.Background, run *retentionWorkerRun) (*api.Writing, error) {
	if err := retentionCheckLease(b, run.Owner); err != nil {
		return nil, err
	}
	policy, err := retentionStoredPolicy(b)
	if err != nil {
		return nil, err
	}
	if policy.State != "active" || policy.Revision != run.Policy.Revision {
		return nil, errRetentionSuperseded
	}
	if _, err := c.activeRetention(b, run.Policy.Revision); err != nil {
		return nil, err
	}
	profile, active, err := b.LiveProfile(scanText(policy.Row, "profile_id"))
	if err != nil {
		return nil, err
	}
	if !active || profile.AccountID != scanText(policy.Row, "account_id") {
		return nil, api.Fail(403, recordingRetentionRefusal)
	}
	w := b.As(profile)
	if err := retentionAdmin(&w.Scope); err != nil {
		return nil, err
	}
	return w, nil
}

func (c *recordingCleanup) renewRetention(ctx context.Context, k *api.Kernel, run *retentionWorkerRun) error {
	return k.BackgroundWrite(ctx, func(b *api.Background) error {
		if _, err := c.retentionCheckOwner(b, run); err != nil {
			return err
		}
		_, err := b.Exec("UPDATE recording_retention_worker SET lease_until=? WHERE id='recordings' AND lease_owner=?", b.Now()+retentionLeaseMs, run.Owner)
		return err
	})
}

func saveRetentionCursor(b *api.Background, cursor retentionWorkerCursor) error {
	_, err := b.Exec("UPDATE recording_retention_worker SET policy_revision=?,cursor_owner=?,cursor_after=? WHERE id='recordings'",
		cursor.Revision, cursor.OwnerIndex, cursor.After)
	return err
}

func (run *retentionWorkerRun) saveCursor(ctx context.Context, k *api.Kernel) error {
	return k.BackgroundWrite(ctx, func(b *api.Background) error {
		if err := retentionCheckLease(b, run.Owner); err != nil {
			return err
		}
		return saveRetentionCursor(b, run.Cursor)
	})
}

func (run *retentionWorkerRun) recordPass(ctx context.Context, k *api.Kernel, withCursor bool, delay time.Duration) {
	_ = k.BackgroundWrite(ctx, func(b *api.Background) error {
		worker, err := retentionWorkerRow(b)
		if err != nil {
			return err
		}
		if run.Owner != "" && scanText(worker, "lease_owner") != run.Owner ||
			run.Owner == "" && worker["lease_owner"].Truthy() && api.Number(worker["lease_until"].JS()) > float64(b.Now()) {
			return nil
		}
		counts := run.Counts
		if _, err := b.Exec(`UPDATE recording_retention_worker SET last_pass_at=?,last_outcome=?,last_examined=?,last_proposed=?,
			last_hidden=?,last_refused=?,next_pass_at=? WHERE id='recordings'`,
			b.Now(), counts.Outcome, counts.Examined, counts.Proposed, counts.Hidden, counts.Refused, b.Now()+delay.Milliseconds()); err != nil {
			return err
		}
		if withCursor {
			return saveRetentionCursor(b, run.Cursor)
		}
		return nil
	})
}

func (c *recordingCleanup) runRetentionPass(ctx context.Context, k *api.Kernel) (retentionCountsResult, error) {
	run := &retentionWorkerRun{PassID: newID()}
	if err := c.pauseRetention(ctx, k); err != nil {
		return run.Counts, err
	}
	if err := c.resumeLifecycle(ctx, k); err != nil {
		return run.Counts, err
	}
	var waiting bool
	err := k.BackgroundRead(ctx, func(b *api.Background) error {
		var err error
		run.Policy, err = retentionStoredPolicy(b)
		if err != nil || run.Policy.State != "active" {
			return err
		}
		reasons, err := c.retentionPrerequisites(b)
		waiting = len(reasons) != 0
		return err
	})
	if err != nil {
		return run.Counts, err
	}
	if run.Policy.State != "active" {
		run.Counts.Outcome = run.Policy.State
		return run.Counts, nil
	}
	if waiting {
		run.Counts.Outcome = "waiting"
		run.recordPass(ctx, k, false, time.Hour)
		return run.Counts, nil
	}
	run.Owner = newID()
	acquired, err := retentionTakeLease(ctx, k, run.Owner)
	if err != nil {
		return run.Counts, err
	}
	if !acquired {
		run.Counts.Outcome = "busy"
		return run.Counts, nil
	}
	defer retentionReleaseLease(ctx, k, run.Owner)
	err = c.scanRetentionPass(ctx, k, run)
	if err != nil {
		_ = c.pauseRetention(ctx, k)
		run.Counts.Outcome = "failed"
		_ = k.BackgroundRead(ctx, func(b *api.Background) error {
			policy, e := retentionStoredPolicy(b)
			if e == nil && policy.State == "paused" {
				run.Counts.Outcome = "paused"
			} else if errors.Is(err, errRetentionSuperseded) {
				run.Counts.Outcome = "superseded"
			}
			return e
		})
		if errors.Is(err, errRetentionLease) {
			run.Counts.Outcome = "superseded"
			return run.Counts, nil
		}
		run.recordPass(ctx, k, false, time.Hour)
		if run.Counts.Outcome != "failed" {
			return run.Counts, nil
		}
		return run.Counts, err
	}
	delay := 24 * time.Hour
	switch run.Counts.Outcome {
	case "more":
		delay = 5 * time.Minute
	case "capped":
		delay = time.Hour
	}
	run.recordPass(ctx, k, true, delay)
	return run.Counts, nil
}

func (c *recordingCleanup) scanRetentionPass(ctx context.Context, k *api.Kernel, run *retentionWorkerRun) error {
	if err := c.recoverRetentionAttempts(ctx, k, run); err != nil {
		return err
	}
	run.Cursor.Revision = run.Policy.Revision
	if err := k.BackgroundRead(ctx, func(b *api.Background) error {
		row, err := retentionWorkerRow(b)
		if err == nil && row["policy_revision"].JS() == float64(run.Policy.Revision) {
			run.Cursor.OwnerIndex, err = retentionCursorIndex(row["cursor_owner"].JS(), len(run.Policy.Owners))
			run.Cursor.After = scanText(row, "cursor_after")
		}
		return err
	}); err != nil {
		return err
	}
	run.Counts.Outcome = "more"
	for run.Counts.Examined < 512 && run.Counts.Hidden < 64 && run.Counts.Proposed < 64 {
		if err := c.renewRetention(ctx, k, run); err != nil {
			return err
		}
		if run.Cursor.OwnerIndex >= len(run.Policy.Owners) {
			run.Counts.Outcome = "complete"
			run.Cursor = retentionWorkerCursor{Revision: run.Policy.Revision}
			return nil
		}
		rows, eligible, err := c.scanRetentionChunk(ctx, k, run)
		if err != nil {
			return err
		}
		if len(rows) == 0 {
			run.Cursor.OwnerIndex++
			run.Cursor.After = ""
			if err := run.saveCursor(ctx, k); err != nil {
				return err
			}
			continue
		}
		stopped, err := c.processRetentionChunk(ctx, k, run, eligible)
		if err != nil {
			return err
		}
		if stopped == "" {
			run.Cursor.After = rows[len(rows)-1]
		} else if index := slices.Index(rows, stopped); index > 0 {
			run.Cursor.After = rows[index-1]
		}
		if err := run.saveCursor(ctx, k); err != nil || stopped != "" {
			return err
		}
	}
	return nil
}

func (c *recordingCleanup) scanRetentionChunk(ctx context.Context, k *api.Kernel, run *retentionWorkerRun) ([]string, []retentionSnapshot, error) {
	examined := []string{}
	eligible := []retentionSnapshot{}
	err := k.BackgroundRead(ctx, func(b *api.Background) error {
		w, err := c.retentionCheckOwner(b, run)
		if err != nil {
			return err
		}
		rows, err := scanRows(b, "SELECT * FROM dvr_recordings WHERE profile_id=? AND id>? ORDER BY id LIMIT ?",
			run.Policy.Owners[run.Cursor.OwnerIndex], run.Cursor.After, min(64, 512-run.Counts.Examined))
		if err != nil {
			return err
		}
		for _, row := range rows {
			run.Counts.Examined++
			examined = append(examined, scanText(row, "id"))
			info, reasons, err := c.inspectRetention(&w.Scope, run.Policy, row, true, true)
			if err != nil {
				return err
			}
			if len(reasons) == 0 {
				eligible = append(eligible, info)
			}
		}
		return nil
	})
	return examined, eligible, err
}

func (c *recordingCleanup) processRetentionChunk(ctx context.Context, k *api.Kernel, run *retentionWorkerRun, candidates []retentionSnapshot) (string, error) {
	for start := 0; start < len(candidates); {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		room := 64 - run.Counts.Proposed
		if run.Policy.Mode == "hide" {
			room = 64 - run.Counts.Hidden
		}
		if room <= 0 {
			return candidates[start].ID, nil
		}
		end := min(len(candidates), start+min(room, 8))
		group := candidates[start:end]
		if run.Policy.Mode == "propose" {
			stopped, err := c.addRetentionProposals(ctx, k, run, group)
			if stopped != "" || err != nil {
				return stopped, err
			}
		} else if err := c.attemptRetentionHide(ctx, k, run, group); err != nil {
			return "", err
		}
		start = end
	}
	return "", nil
}

func (c *recordingCleanup) addRetentionProposals(ctx context.Context, k *api.Kernel, run *retentionWorkerRun, group []retentionSnapshot) (string, error) {
	var stopped string
	err := k.BackgroundWrite(ctx, func(b *api.Background) error {
		w, err := c.retentionCheckOwner(b, run)
		if err != nil {
			return err
		}
		pending, err := retentionPending(w, run.Policy.Revision)
		if err != nil {
			return err
		}
		room := 256 - pending.Items
		for _, item := range group {
			if room <= 0 {
				stopped = item.ID
				run.Counts.Outcome = "capped"
				return nil
			}
			row, err := firstRow(w, "SELECT * FROM dvr_recordings WHERE id=?", item.ID)
			if err != nil {
				return err
			}
			if row == nil {
				run.Counts.Refused++
				continue
			}
			_, reasons, err := c.inspectRetention(&w.Scope, run.Policy, row, true, true)
			if err != nil {
				return err
			}
			if len(reasons) != 0 {
				run.Counts.Refused++
				continue
			}
			if err := addRetentionProposal(w, run, item); err != nil {
				return err
			}
			room--
			run.Counts.Proposed++
		}
		return nil
	})
	return stopped, err
}

func addRetentionProposal(w *api.Writing, run *retentionWorkerRun, item retentionSnapshot) error {
	proposal, err := firstRow(w, "SELECT * FROM recording_retention_proposals WHERE id=?", run.ProposalID)
	if err != nil {
		return err
	}
	items := proposal["items"].JS()
	at := w.Now()
	if proposal == nil || api.Number(items) >= 64 || scanText(proposal, "state") != "pending" {
		run.ProposalID, items = newID(), 0
		if _, err := w.Exec("INSERT INTO recording_retention_proposals VALUES (?,?,?,?,?,'pending',0,?)", run.ProposalID,
			run.Policy.Revision, run.Policy.Basis, run.PassID, at, at); err != nil {
			return err
		}
	}
	if _, err := w.Exec("INSERT INTO recording_retention_proposal_items VALUES (?,?,?,?,'pending',NULL,?)",
		run.ProposalID, items, item.ID, item.Owner, at); err != nil {
		return err
	}
	if _, err := w.Exec("UPDATE recording_retention_proposals SET items=items+1,updated_at=? WHERE id=?", at, run.ProposalID); err != nil {
		return err
	}
	if _, err := w.Exec("INSERT INTO recording_retention_decisions VALUES (?,?,'proposed',?,?)",
		run.Policy.Revision, item.ID, run.ProposalID, at); err != nil {
		return err
	}
	return writeRetentionAudit(w, "proposed", run.Policy.Revision, nil, run.ProposalID, item.ID, nil, nil)
}
