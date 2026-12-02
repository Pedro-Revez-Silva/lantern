package routes

import (
	"context"
	"errors"
	"slices"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
)

func libraryRetentionReviewRow(q recordingQueries, profile api.Profile, id string) (media.Row, error) {
	row, err := firstRow(q, "SELECT * FROM library_retention_reviews WHERE id=? AND profile_id=? AND account_id=?", id, profile.ID, profile.AccountID)
	if err == nil && row == nil {
		err = api.Fail(404, "This review is unavailable.")
	}
	return row, err
}

func retentionQuarantinePreview(q recordingQueries, review media.Row) (media.Row, error) {
	return firstRow(q, "SELECT confirmed_at,operation_id,expires_at FROM media_quarantine_previews WHERE id=?", review["quarantine_preview_id"].JS())
}

func settleLibraryRetentionReview(w *api.Writing, row media.Row, operation string) error {
	if row == nil || row["confirmed_at"].JS() != nil {
		return nil
	}
	review, proposal := scanText(row, "id"), scanText(row, "proposal_id")
	revision := retentionNumber(row, "policy_revision")
	op, err := quarantineOperationRow(w, operation)
	if err != nil {
		return err
	}
	snapshots, _, err := libraryRetentionStoredReview(row)
	if err != nil {
		return err
	}
	if _, err := w.Exec("UPDATE library_retention_reviews SET state='applied',confirmed_at=?,operation_id=? WHERE id=? AND confirmed_at IS NULL", w.Now(), operation, review); err != nil {
		return err
	}
	nothingMoved := slices.Contains([]string{"not-moved", "conflict"}, scanText(op, "state"))
	kind := "moved"
	if nothingMoved {
		kind = "not-moved"
	}
	for _, snap := range snapshots {
		if nothingMoved {
			if err := writeLibraryRetentionDecision(w, revision, snap.FileIDs, "proposed", proposal); err != nil {
				return err
			}
			continue
		}
		if err := writeLibraryRetentionDecision(w, revision, snap.FileIDs, "quarantined", review); err != nil {
			return err
		}
		if _, err := w.Exec("UPDATE library_retention_proposal_items SET state='quarantined',review_id=?,updated_at=? WHERE proposal_id=? AND group_id=? AND state='pending'",
			review, w.Now(), proposal, snap.GroupID); err != nil {
			return err
		}
	}
	if err := writeLibraryRetentionAudit(w, kind, revision, review, proposal, nil, operation, row["profile_id"].JS()); err != nil {
		return err
	}
	return closeLibraryRetentionProposal(w, proposal)
}

func retireLibraryRetentionReview(w *api.Writing, row media.Row, state, message string) error {
	if row == nil || row["confirmed_at"].JS() != nil || !slices.Contains([]string{"ready", "attempting"}, scanText(row, "state")) {
		return nil
	}
	q, err := retentionQuarantinePreview(w, row)
	if err != nil || q["confirmed_at"].JS() != nil {
		return err
	}
	snapshots, _, err := libraryRetentionStoredReview(row)
	if err != nil {
		return err
	}
	review, proposal := scanText(row, "id"), scanText(row, "proposal_id")
	revision := retentionNumber(row, "policy_revision")
	units := jsstring.Units(message)
	if _, err := w.Exec("UPDATE library_retention_reviews SET state=?,refusal=? WHERE id=? AND confirmed_at IS NULL", state, jsstring.FromUnits(units[:min(len(units), 500)]), review); err != nil {
		return err
	}
	for _, snap := range snapshots {
		for _, id := range snap.FileIDs {
			if _, err := w.Exec("UPDATE library_retention_decisions SET kind='proposed',ref=?,at=? WHERE policy_revision=? AND file_id=? AND kind='attempted' AND ref=?",
				proposal, w.Now(), revision, id, review); err != nil {
				return err
			}
		}
	}
	return writeLibraryRetentionAudit(w, state, revision, review, proposal, nil, nil, nil)
}

func (c *libraryCleanup) retentionQuarantineRun(row media.Row) *quarantineConfirmation {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.confirmations[scanText(row, "quarantine_preview_id")]
}

func (c *libraryCleanup) readyToSettleRetention(q recordingQueries, row media.Row, now int64) (media.Row, bool, error) {
	if row["confirmed_at"].JS() != nil || !slices.Contains([]string{"ready", "attempting"}, scanText(row, "state")) || c.retentionQuarantineRun(row) != nil {
		return nil, false, nil
	}
	preview, err := retentionQuarantinePreview(q, row)
	if err != nil {
		return nil, false, err
	}
	return preview, preview == nil || preview["confirmed_at"].JS() != nil || api.Number(preview["expires_at"].JS()) <= float64(now), nil
}

func (c *libraryCleanup) settleLibraryRetentionAttempt(w *api.Writing, row media.Row) error {
	preview, needed, err := c.readyToSettleRetention(w, row, w.Now())
	if err != nil || !needed {
		return err
	}
	if preview["confirmed_at"].JS() != nil {
		return settleLibraryRetentionReview(w, row, scanText(preview, "operation_id"))
	}
	return retireLibraryRetentionReview(w, row, "refused", "The reviewed move expired before it was confirmed. Nothing moved.")
}

func (c *libraryCleanup) settleLibraryRetentionAttempts(ctx context.Context, k *api.Kernel) error {
	var ids []string
	err := k.BackgroundRead(ctx, func(b *api.Background) error {
		rows, err := scanRows(b, "SELECT * FROM library_retention_reviews WHERE state IN ('ready','attempting') ORDER BY created_at LIMIT 32")
		if err != nil {
			return err
		}
		for _, row := range rows {
			_, needed, err := c.readyToSettleRetention(b, row, b.Now())
			if err != nil {
				return err
			}
			if needed {
				ids = append(ids, scanText(row, "id"))
			}
		}
		return nil
	})
	if err != nil || len(ids) == 0 {
		return err
	}
	return k.BackgroundWrite(ctx, func(b *api.Background) error {
		w := b.As(api.Profile{})
		for _, id := range ids {
			row, err := firstRow(w, "SELECT * FROM library_retention_reviews WHERE id=?", id)
			if err != nil {
				return err
			}
			if err := c.settleLibraryRetentionAttempt(w, row); err != nil {
				return err
			}
		}
		return nil
	})
}

func (c *libraryCleanup) retentionReceipt(s *api.Scope, row media.Row, replay bool) (*jsjson.Object, error) {
	id := scanText(row, "operation_id")
	if id == "" {
		return nil, api.Fail(503, "This receipt is unavailable.")
	}
	_, review, err := libraryRetentionStoredReview(row)
	if err != nil {
		return nil, err
	}
	op, err := quarantineOperationRow(s, id)
	if err != nil {
		return nil, err
	}
	if op == nil {
		return nil, api.Fail(503, "This receipt is unavailable.")
	}
	operation, err := c.quarantineOperationOf(s, op, false)
	if err != nil {
		return nil, err
	}
	return retentionObject("reviewId", row["id"].JS(), "reviewDigest", row["digest"].JS(), "quarantineReviewId", review.Review.ID,
		"quarantineReviewDigest", review.Review.Digest, "proposalId", row["proposal_id"].JS(),
		"quarantine", quarantineReceiptDTO{operation, replay, operation.State}, "replayed", replay), nil
}

func (c *libraryCleanup) retentionReview(r *api.Request, id string) (api.Response, error) {
	var settle bool
	if err := r.Read(func(s *api.Scope) error {
		row, err := libraryRetentionReviewRow(s, s.Profile, id)
		if err != nil {
			return err
		}
		_, settle, err = c.readyToSettleRetention(s, row, s.Now())
		return err
	}); err != nil {
		return api.Response{}, err
	}
	if settle {
		if err := r.Write(func(w *api.Writing) error {
			if err := libraryRetentionAdmin(&w.Scope); err != nil {
				return err
			}
			row, err := libraryRetentionReviewRow(w, w.Profile, id)
			if err != nil {
				return err
			}
			return c.settleLibraryRetentionAttempt(w, row)
		}); err != nil {
			return api.Response{}, err
		}
	}
	var reply any
	err := r.Read(func(s *api.Scope) error {
		row, err := libraryRetentionReviewRow(s, s.Profile, id)
		if err != nil {
			return err
		}
		review, err := libraryRetentionReviewDTO(row)
		if err != nil {
			return err
		}
		state := scanText(row, "state")
		confirmed := row["confirmed_at"].JS() != nil
		var receipt, refusal any
		if confirmed {
			receipt, err = c.retentionReceipt(s, row, true)
			if err != nil {
				return err
			}
		}
		if state == "refused" || state == "abandoned" {
			refusal = row["refusal"].JS()
			if refusal == nil {
				refusal = "Not applied."
			}
		}
		reply = retentionObject("review", review, "state", state, "confirmed", confirmed, "expired", !confirmed && api.Number(row["expires_at"].JS()) <= float64(s.Now()), "refusal", refusal, "receipt", receipt)
		return nil
	})
	return purgeResponse(200, reply, err)
}

func confirmedLibraryRetentionReview(q recordingQueries, profile api.Profile, id, digest string) (media.Row, error) {
	row, err := libraryRetentionReviewRow(q, profile, id)
	if err == nil && scanText(row, "digest") != digest {
		err = api.Fail(409, "This review changed. Review the current state again.")
	}
	return row, err
}

func (c *libraryCleanup) confirmRetentionMove(r *api.Request, id string, input any) (api.Response, error) {
	digest, err := libraryRetentionConfirmation(input)
	if err != nil {
		return api.Response{}, err
	}
	var row, prior media.Row
	var binding libraryRetentionBinding
	var scoped *api.Request
	err = r.Read(func(s *api.Scope) error {
		var err error
		row, err = confirmedLibraryRetentionReview(s, s.Profile, id, digest)
		if err != nil || row["confirmed_at"].JS() != nil {
			return err
		}
		prior, err = retentionQuarantinePreview(s, row)
		if err != nil || prior["confirmed_at"].JS() != nil {
			return err
		}
		state := scanText(row, "state")
		if state != "ready" && state != "attempting" {
			if refusal := scanText(row, "refusal"); refusal != "" {
				return api.Fail(409, "This review can no longer apply: "+refusal)
			}
			return api.Fail(409, "This review is no longer current.")
		}
		if state == "ready" && api.Number(row["expires_at"].JS()) <= float64(s.Now()) {
			return api.Fail(409, "This review expired. Review again.")
		}
		snapshots, _, err := libraryRetentionStoredReview(row)
		if err != nil {
			return err
		}
		binding = libraryRetentionBinding{s.Profile.ID, s.Profile.AccountID, scanText(row, "proposal_id"), id, scanText(row, "quarantine_preview_id"),
			retentionNumber(row, "policy_revision"), snapshots}
		scoped = r.BindScope(r.HTTP, s, nil, func(s *api.Scope) error { return c.libraryRetentionGuard(s, binding) })
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	if row["confirmed_at"].JS() != nil {
		return c.retentionConfirmReply(r, id, digest, true)
	}
	if prior["confirmed_at"].JS() != nil {
		if live := c.retentionQuarantineRun(row); live != nil {
			select {
			case <-live.done:
			case <-r.Context().Done():
				return api.Response{}, r.Context().Err()
			}
		}
		if err := c.finishRetentionMove(r, id, scanText(prior, "operation_id")); err != nil {
			return api.Response{}, err
		}
		return c.retentionConfirmReply(r, id, digest, true)
	}
	if err := c.recordRetentionAttempt(r, binding, digest); err != nil {
		return api.Response{}, err
	}
	res, err := c.confirmQuarantineWithReceipt(scoped, r, "quarantine", binding.preview, scanText(row, "quarantine_digest"))
	var operation string
	var replay bool
	if err != nil {
		_ = c.pauseLibraryRetention(r.Context(), r.Kernel())
		var latest media.Row
		if readErr := r.Kernel().BackgroundRead(r.Context(), func(b *api.Background) error {
			var e error
			latest, e = retentionQuarantinePreview(b, row)
			return e
		}); readErr != nil {
			return api.Response{}, readErr
		}
		if latest["confirmed_at"].JS() == nil {
			var denied *api.Error
			if errors.As(err, &denied) && denied.Status < 500 {
				_ = r.Kernel().BackgroundWrite(r.Context(), func(b *api.Background) error {
					w := b.As(api.Profile{})
					current, err := firstRow(w, "SELECT * FROM library_retention_reviews WHERE id=?", id)
					if err != nil {
						return err
					}
					return retireLibraryRetentionReview(w, current, "refused", denied.Message)
				})
			}
			return api.Response{}, err
		}
		operation, replay = scanText(latest, "operation_id"), true
	} else {
		receipt, ok := res.Body.(quarantineReceiptDTO)
		if !ok {
			return api.Response{}, api.Fail(503, "This receipt is unavailable.")
		}
		operation, replay = receipt.Operation.ID, receipt.Replayed
	}
	if err := c.finishRetentionMove(r, id, operation); err != nil {
		return api.Response{}, err
	}
	return c.retentionConfirmReply(r, id, digest, replay)
}

func (c *libraryCleanup) recordRetentionAttempt(r *api.Request, binding libraryRetentionBinding, digest string) error {
	return r.Write(func(w *api.Writing) error {
		if err := libraryRetentionAdmin(&w.Scope); err != nil {
			return err
		}
		review, err := confirmedLibraryRetentionReview(w, w.Profile, binding.review, digest)
		if err != nil {
			return err
		}
		state := scanText(review, "state")
		if review["confirmed_at"].JS() != nil || state != "ready" && state != "attempting" {
			return api.Fail(409, "This review changed. Check its state.")
		}
		if state == "attempting" {
			return nil
		}
		if _, err := c.activeRetention(w, binding.revision); err != nil {
			return err
		}
		for _, snap := range binding.snapshots {
			if err := checkLibraryRetentionDecisions(w, binding.revision, snap.FileIDs, "proposed", binding.proposal); err != nil {
				return err
			}
		}
		for _, snap := range binding.snapshots {
			if err := writeLibraryRetentionDecision(w, binding.revision, snap.FileIDs, "attempted", binding.review); err != nil {
				return err
			}
		}
		if _, err := w.Exec("UPDATE library_retention_reviews SET state='attempting',attempted_at=? WHERE id=? AND state='ready'", w.Now(), binding.review); err != nil {
			return err
		}
		return writeLibraryRetentionAudit(w, "attempt", binding.revision, binding.review, binding.proposal, nil, nil, w.Profile.ID)
	})
}

func (c *libraryCleanup) finishRetentionMove(r *api.Request, id, operation string) error {
	return r.Kernel().BackgroundWrite(r.Context(), func(b *api.Background) error {
		w := b.As(api.Profile{})
		row, err := firstRow(w, "SELECT * FROM library_retention_reviews WHERE id=?", id)
		if err != nil {
			return err
		}
		return settleLibraryRetentionReview(w, row, operation)
	})
}

func (c *libraryCleanup) retentionConfirmReply(r *api.Request, id, digest string, replay bool) (api.Response, error) {
	var reply any
	err := r.Read(func(s *api.Scope) error {
		row, err := confirmedLibraryRetentionReview(s, s.Profile, id, digest)
		if err != nil {
			return err
		}
		reply, err = c.retentionReceipt(s, row, replay)
		return err
	})
	return purgeResponse(200, reply, err)
}
