package routes

import (
	"context"
	"errors"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

func (c *recordingCleanup) attemptRetentionHide(ctx context.Context, k *api.Kernel, run *retentionWorkerRun, group []retentionSnapshot) error {
	key := newID()
	accepted, err := c.recordRetentionAttempt(ctx, k, run, key, group)
	if err != nil {
		return err
	}
	run.Counts.Refused += len(group) - len(accepted)
	if len(accepted) == 0 {
		return nil
	}
	if err := c.prepareAutomaticRetention(ctx, k, run, key, accepted); err != nil {
		if errors.Is(err, errRetentionLease) {
			return err
		}
		if err := retireRetention(ctx, k, key, "refused", err.Error()); err != nil {
			return err
		}
		run.Counts.Refused += len(accepted)
		return nil
	}
	hidden, err := c.confirmAutomaticRetention(ctx, k, run, key)
	if err != nil {
		return err
	}
	if hidden {
		run.Counts.Hidden += len(accepted)
	} else {
		run.Counts.Refused += len(accepted)
	}
	return nil
}

func (c *recordingCleanup) recordRetentionAttempt(ctx context.Context, k *api.Kernel, run *retentionWorkerRun, key string, group []retentionSnapshot) ([]retentionSnapshot, error) {
	accepted := []retentionSnapshot{}
	err := k.BackgroundWrite(ctx, func(b *api.Background) error {
		w, err := c.retentionCheckOwner(b, run)
		if err != nil {
			return err
		}
		if run.Policy.Basis != "completion" || run.Policy.Mode != "hide" {
			return api.Fail(409, "Recording retention no longer hides automatically. Nothing was changed.")
		}
		for _, item := range group {
			row, err := firstRow(w, "SELECT * FROM dvr_recordings WHERE id=?", item.ID)
			if err != nil {
				return err
			}
			if row == nil {
				continue
			}
			info, reasons, err := c.inspectRetention(&w.Scope, run.Policy, row, true, true)
			if err != nil {
				return err
			}
			if len(reasons) == 0 && info == item {
				accepted = append(accepted, item)
			}
		}
		if len(accepted) == 0 {
			return nil
		}
		serial, err := jsjson.Marshal(accepted)
		if err != nil {
			return err
		}
		now := w.Now()
		digest, err := cleanupDigest(struct {
			Key      string `json:"key"`
			Revision int64  `json:"revision"`
			Snapshot string `json:"snapshot"`
			At       int64  `json:"at"`
		}{key, run.Policy.Revision, string(serial), now})
		if err != nil {
			return err
		}
		if _, err := w.Exec("INSERT INTO recording_retention_reviews VALUES (?,'automatic',NULL,?,?,?,NULL,NULL,?,?,?,?,'preparing',NULL,NULL,NULL,NULL)",
			key, run.Policy.Revision, w.Profile.ID, w.Profile.AccountID, string(serial), digest, now, now+recordingCleanupReviewMs); err != nil {
			return err
		}
		for _, item := range accepted {
			if _, err := w.Exec("INSERT INTO recording_retention_decisions VALUES (?,?,'attempted',?,?)", run.Policy.Revision, item.ID, key, now); err != nil {
				return err
			}
			if err := writeRetentionAudit(w, "attempt", run.Policy.Revision, key, nil, item.ID, nil, nil); err != nil {
				return err
			}
		}
		return nil
	})
	return accepted, err
}

func (c *recordingCleanup) prepareAutomaticRetention(ctx context.Context, k *api.Kernel, run *retentionWorkerRun, key string, accepted []retentionSnapshot) error {
	return k.BackgroundWrite(ctx, func(b *api.Background) error {
		w, err := c.retentionCheckOwner(b, run)
		if err != nil {
			return err
		}
		row, err := firstRow(w, "SELECT * FROM recording_retention_reviews WHERE kind='automatic' AND state='preparing' AND id=?", key)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(409, "This retention attempt is no longer current. Nothing was changed.")
		}
		if err := c.verifyRetentionSnapshots(&w.Scope, run.Policy, accepted, "attempted", key); err != nil {
			return err
		}
		items := make([]lifecycleItemInput, 0, len(accepted))
		for _, item := range accepted {
			items = append(items, lifecycleItemInput{item.ID, item.Revision})
		}
		hide, err := c.prepareRetentionHide(w, items, "Automatic recording retention")
		if err != nil {
			return err
		}
		_, err = w.Exec("UPDATE recording_retention_reviews SET lifecycle_review_id=?,lifecycle_digest=?,state='ready',attempted_at=? WHERE id=? AND state='preparing'",
			hide["id"].JS(), hide["digest"].JS(), w.Now(), key)
		return err
	})
}

func automaticRetentionReview(q recordingQueries, key string) (media.Row, error) {
	return firstRow(q, "SELECT * FROM recording_retention_reviews WHERE id=? AND kind='automatic'", key)
}

func (c *recordingCleanup) confirmAutomaticRetention(ctx context.Context, k *api.Kernel, run *retentionWorkerRun, key string) (bool, error) {
	var review, hide media.Row
	if err := k.BackgroundRead(ctx, func(b *api.Background) error {
		var err error
		review, err = automaticRetentionReview(b, key)
		if err != nil {
			return err
		}
		hide, err = retentionHideRow(b, review)
		return err
	}); err != nil {
		return false, err
	}
	if hide["confirmed_at"].JS() != nil {
		return true, settleAutomaticRetention(ctx, k, run.Owner, key)
	}
	if hide == nil || api.Number(hide["expires_at"].JS()) <= float64(k.Now()) {
		return false, retireRetention(ctx, k, key, "refused", "The reviewed hide expired before it was confirmed.")
	}
	err := c.applyAutomaticRetention(ctx, k, run, review, hide)
	if err != nil {
		if errors.Is(err, errRetentionLease) {
			return false, err
		}
		var refusal *api.Error
		if errors.As(err, &refusal) && refusal.Status < 500 {
			return false, retireRetention(ctx, k, key, "refused", refusal.Message)
		}
		return false, err
	}
	return true, settleAutomaticRetention(ctx, k, run.Owner, key)
}

func (c *recordingCleanup) applyAutomaticRetention(ctx context.Context, k *api.Kernel, run *retentionWorkerRun, review, hide media.Row) error {
	items, err := lifecycleReadSnapshot(hide)
	if err != nil {
		return err
	}
	selected, err := parseRetentionSnapshot(review)
	if err != nil {
		return err
	}
	key, hideID := scanText(review, "id"), scanText(hide, "id")
	if len(items) != len(selected) {
		return api.ErrUnproven
	}
	resources := make([]api.ClaimResource, 0, len(items))
	for i, item := range items {
		if item.ID != selected[i].ID || item.Revision != selected[i].Revision {
			return api.ErrUnproven
		}
		resources = append(resources, api.RecordingScope(item.ID))
	}
	fence := func(b *api.Background, checkClaims bool) (*api.Writing, media.Row, error) {
		w, err := c.retentionCheckOwner(b, run)
		if err != nil {
			return nil, nil, err
		}
		if run.Policy.Mode != "hide" || run.Policy.Basis != "completion" {
			return nil, nil, api.Fail(409, "Recording retention no longer hides automatically. Nothing was changed.")
		}
		if int64(api.Number(review["policy_revision"].JS())) != run.Policy.Revision {
			return nil, nil, api.Fail(409, "Recording retention changed or is off. Review the current state again. Nothing was changed.")
		}
		attempt, err := automaticRetentionReview(w, key)
		if err != nil {
			return nil, nil, err
		}
		if scanText(attempt, "state") != "ready" || scanText(attempt, "snapshot") != scanText(review, "snapshot") ||
			scanText(attempt, "lifecycle_review_id") != hideID || scanText(attempt, "lifecycle_digest") != scanText(hide, "digest") {
			return nil, nil, api.Fail(409, "This retention attempt is no longer current. Nothing was changed.")
		}
		row, err := loadLifecycleReview(&w.Scope, "hide", hideID, scanText(hide, "digest"))
		if err != nil {
			return nil, nil, err
		}
		if row["confirmed_at"].JS() != nil {
			return nil, nil, errLifecycleReplay
		}
		if api.Number(row["expires_at"].JS()) <= float64(w.Now()) {
			return nil, nil, api.Fail(409, "This review expired. Review again.")
		}
		if scanText(row, "snapshot") != scanText(hide, "snapshot") {
			return nil, nil, api.Fail(409, "This review changed. Review the current state again.")
		}
		if err := c.verifyRetentionSnapshots(&w.Scope, run.Policy, selected, "attempted", key); err != nil {
			return nil, nil, err
		}
		if err := c.checkLifecycleAction(&w.Scope, "hide", nil); err != nil {
			return nil, nil, err
		}
		for _, item := range items {
			fresh, err := c.reviewEvidence(&w.Scope, item.ID, "hide", nil, nil, checkClaims)
			if err != nil {
				return nil, nil, err
			}
			if fresh != item {
				return nil, nil, api.Fail(409, "This recording, its protection or its storage changed. Review again.")
			}
		}
		return w, row, nil
	}
	claim, err := k.AcquireRecordedBackgroundClaim(ctx, "lifecycle", resources, func(b *api.Background) (*api.Writing, error) {
		w, _, err := fence(b, true)
		return w, err
	}, func(w *api.Writing, ref api.ClaimReference) error {
		return recordLifecycleClaim(w, ref, hideID)
	})
	if errors.Is(err, errLifecycleReplay) {
		return nil
	}
	if err != nil {
		return err
	}
	defer claim.Release()
	err = k.BackgroundWrite(ctx, func(b *api.Background) error {
		if err := claim.CheckBackground(b); err != nil {
			return err
		}
		w, row, err := fence(b, false)
		if err != nil {
			return err
		}
		if err := applyLifecycleReview(w, row, items, newID()); err != nil {
			return err
		}
		return claim.ReleaseIn(w)
	})
	if errors.Is(err, errLifecycleReplay) {
		return nil
	}
	return err
}

func settleAutomaticRetention(ctx context.Context, k *api.Kernel, owner, key string) error {
	return k.BackgroundWrite(ctx, func(b *api.Background) error {
		if owner != "" {
			if err := retentionCheckLease(b, owner); err != nil {
				return err
			}
		}
		row, err := automaticRetentionReview(b, key)
		if err != nil || row == nil || row["confirmed_at"].JS() != nil {
			return err
		}
		hide, err := retentionHideRow(b, row)
		if err != nil || hide["confirmed_at"].JS() == nil {
			return err
		}
		return settleRetentionReview(b.As(api.Profile{}), row, scanText(hide, "operation_id"))
	})
}

func retireRetention(ctx context.Context, k *api.Kernel, key, state, message string) error {
	return k.BackgroundWrite(ctx, func(b *api.Background) error {
		row, err := automaticRetentionReview(b, key)
		if err != nil || row == nil || row["confirmed_at"].JS() != nil {
			return err
		}
		current := scanText(row, "state")
		if current != "preparing" && current != "ready" {
			return nil
		}
		hide, err := retentionHideRow(b, row)
		if err != nil {
			return err
		}
		if hide["confirmed_at"].JS() != nil {
			return settleRetentionReview(b.As(api.Profile{}), row, scanText(hide, "operation_id"))
		}
		chars := []rune(message)
		if _, err := b.Exec("UPDATE recording_retention_reviews SET state=?,refusal=? WHERE id=? AND confirmed_at IS NULL", state, string(chars[:min(500, len(chars))]), key); err != nil {
			return err
		}
		revision := int64(api.Number(row["policy_revision"].JS()))
		if _, err := b.Exec("DELETE FROM recording_retention_decisions WHERE policy_revision=? AND kind='attempted' AND ref=?", revision, key); err != nil {
			return err
		}
		return writeRetentionAudit(b.As(api.Profile{}), state, revision, key, nil, nil, nil, nil)
	})
}

func loadRetentionAttempts(q recordingQueries, limit int) ([]media.Row, error) {
	return scanRows(q, "SELECT * FROM recording_retention_reviews WHERE kind='automatic' AND state IN ('preparing','ready') ORDER BY created_at LIMIT ?", limit)
}

func (c *recordingCleanup) recoverRetentionAttempts(ctx context.Context, k *api.Kernel, run *retentionWorkerRun) error {
	var attempts []media.Row
	if err := k.BackgroundRead(ctx, func(b *api.Background) error {
		var err error
		attempts, err = loadRetentionAttempts(b, 64)
		return err
	}); err != nil {
		return err
	}
	for _, attempt := range attempts {
		id := scanText(attempt, "id")
		if scanText(attempt, "state") == "preparing" || !attempt["lifecycle_review_id"].Truthy() {
			if err := retireRetention(ctx, k, id, "abandoned", "The attempt stopped before a reviewed hide was prepared."); err != nil {
				return err
			}
			continue
		}
		if err := c.renewRetention(ctx, k, run); err != nil {
			return err
		}
		hidden, err := c.confirmAutomaticRetention(ctx, k, run, id)
		if err != nil {
			return err
		}
		if hidden {
			items, err := parseRetentionSnapshot(attempt)
			if err != nil {
				return err
			}
			run.Counts.Hidden += len(items)
		}
	}
	return nil
}

func (c *recordingCleanup) settleUnownedAttempts(ctx context.Context, k *api.Kernel) error {
	type pending struct{ ID, State, Reason string }
	var actions []pending
	if err := k.BackgroundRead(ctx, func(b *api.Background) error {
		w, err := retentionWorkerRow(b)
		if err != nil || w["lease_owner"].Truthy() && api.Number(w["lease_until"].JS()) > float64(b.Now()) {
			return err
		}
		attempts, err := loadRetentionAttempts(b, 16)
		if err != nil {
			return err
		}
		for _, row := range attempts {
			hide, err := retentionHideRow(b, row)
			if err != nil {
				return err
			}
			id := scanText(row, "id")
			switch state := scanText(row, "state"); {
			case hide["confirmed_at"].JS() != nil:
				actions = append(actions, pending{id, "applied", ""})
			case state == "preparing" && api.Number(row["expires_at"].JS()) <= float64(b.Now()):
				actions = append(actions, pending{id, "abandoned", "The attempt stopped before a reviewed hide was prepared."})
			case state == "ready" && (hide == nil || api.Number(hide["expires_at"].JS()) <= float64(b.Now())):
				actions = append(actions, pending{id, "refused", "The reviewed hide expired before it was confirmed."})
			}
		}
		return nil
	}); err != nil {
		return err
	}
	for _, action := range actions {
		if action.State == "applied" {
			if err := settleAutomaticRetention(ctx, k, "", action.ID); err != nil {
				return err
			}
		} else if err := retireRetention(ctx, k, action.ID, action.State, action.Reason); err != nil {
			return err
		}
	}
	return nil
}
