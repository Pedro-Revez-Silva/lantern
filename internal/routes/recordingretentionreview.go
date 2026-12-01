package routes

import (
	"encoding/json"
	"errors"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

const retentionHideText = "Hide only the media of these reviewed recordings, exactly like a reviewed hide. Nothing is deleted: media stays on disk, recording history, progress and viewing history stay exactly as they are, and recovery is a separate reviewed action on each recording."

func parseRetentionReview(input any) (string, []lifecycleItemInput, error) {
	obj, ok := input.(*jsjson.Object)
	if !ok || obj.Len() != 2 {
		return "", nil, api.Fail(400, recordingRetentionFields)
	}
	proposal, ok := cleanupIdentity(cleanupField(obj, "proposalId"))
	if !ok {
		return "", nil, api.Fail(400, recordingRetentionFields)
	}
	items := jsjson.NewObject()
	items.Set("items", cleanupField(obj, "items"))
	out, err := parseLifecycleItems(items, "hide")
	var failure *api.Error
	if errors.As(err, &failure) && failure.Message == recordingCleanupFields {
		err = api.Fail(400, recordingRetentionFields)
	}
	return proposal, out.Items, err
}

func (c *recordingCleanup) previewRetentionReview(r *api.Request, input any) (api.Response, error) {
	proposal, items, err := parseRetentionReview(input)
	if err != nil {
		return api.Response{}, err
	}
	if err := c.pauseRetention(r.Context(), r.Kernel()); err != nil {
		return api.Response{}, err
	}
	if err := c.prepareLifecycle(r); err != nil {
		return api.Response{}, err
	}
	key := newID()
	err = r.Write(func(w *api.Writing) error {
		if err := retentionAdmin(&w.Scope); err != nil {
			return err
		}
		list, err := rawRetentionProposal(w, proposal)
		if err != nil {
			return err
		}
		reasons, err := c.retentionPrerequisites(w)
		if err != nil {
			return err
		}
		if len(reasons) != 0 {
			return api.Fail(409, "Recording retention prerequisites are not met now. Nothing was changed.")
		}
		revision := int64(api.Number(list["policy_revision"].JS()))
		policy, err := c.activeRetention(w, revision)
		if err != nil {
			return err
		}
		if scanText(list, "state") != "pending" {
			return api.Fail(409, "This proposal was already decided.")
		}
		snapshots := make([]retentionSnapshot, 0, len(items))
		for _, item := range items {
			listed, err := firstRow(w, "SELECT state FROM recording_retention_proposal_items WHERE proposal_id=? AND recording_id=?", proposal, item.ID)
			if err != nil {
				return err
			}
			if listed == nil {
				return api.Fail(404, "This proposal item is unavailable.")
			}
			if scanText(listed, "state") != "pending" {
				return api.Fail(409, "A recording in this review was already decided.")
			}
			row, err := firstRow(w, "SELECT * FROM dvr_recordings WHERE id=?", item.ID)
			if err != nil {
				return err
			}
			if row == nil {
				return api.Fail(404, "This proposal item is unavailable.")
			}
			found, reasons, err := c.inspectRetention(&w.Scope, policy, row, true, false)
			if err != nil {
				return err
			}
			if len(reasons) != 0 {
				return retentionRefused(reasons)
			}
			if found.Revision != item.Revision {
				return api.Fail(409, "This recording’s media state changed. Review the current state again.")
			}
			snapshots = append(snapshots, found)
		}
		if err := c.verifyRetentionSnapshots(&w.Scope, policy, snapshots, "proposed", proposal); err != nil {
			return err
		}
		if err := retentionReviewLimit(w); err != nil {
			return err
		}
		hide, err := c.prepareRetentionHide(w, items, "Recording retention proposal")
		if err != nil {
			return err
		}
		serial, err := jsjson.Marshal(snapshots)
		if err != nil {
			return err
		}
		now := w.Now()
		digest, err := cleanupDigest(struct {
			Key      string `json:"key"`
			Actor    string `json:"actor"`
			Account  string `json:"account"`
			Proposal string `json:"proposal"`
			Revision int64  `json:"revision"`
			Hide     any    `json:"hide"`
			Snapshot string `json:"snapshot"`
			At       int64  `json:"at"`
		}{key, w.Profile.ID, w.Profile.AccountID, proposal, revision, hide["digest"].JS(), string(serial), now})
		if err != nil {
			return err
		}
		_, err = w.Exec("INSERT INTO recording_retention_reviews VALUES (?,'manual',?,?,?,?,?,?,?,?,?,?,'ready',NULL,NULL,NULL,NULL)",
			key, proposal, revision, w.Profile.ID, w.Profile.AccountID, hide["id"].JS(), hide["digest"].JS(), string(serial), digest, now, hide["expires_at"].JS())
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	var result any
	err = r.Read(func(s *api.Scope) error {
		if err := retentionAdmin(s); err != nil {
			return err
		}
		row, err := manualRetentionReview(s, key)
		if err != nil {
			return err
		}
		result, err = retentionReviewView(s, row)
		return err
	})
	return api.Response{Status: 201, Body: result}, err
}

func (c *recordingCleanup) prepareRetentionHide(w *api.Writing, items []lifecycleItemInput, note string) (media.Row, error) {
	id := newID()
	if err := c.writeLifecycleReview(w, id, "hide", lifecycleReviewInput{Items: items, Note: note}); err != nil {
		return nil, err
	}
	return lifecycleReviewRow(&w.Scope, "hide", id)
}

func (c *recordingCleanup) verifyRetentionSnapshots(s *api.Scope, policy recordingRetentionPolicy, snapshots []retentionSnapshot, kind, ref string) error {
	for _, item := range snapshots {
		row, err := firstRow(s, "SELECT * FROM dvr_recordings WHERE id=?", item.ID)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(409, "This recording changed. Review again.")
		}
		current, reasons, err := c.inspectRetention(s, policy, row, false, false)
		if err != nil {
			return err
		}
		if len(reasons) != 0 {
			return retentionRefused(reasons)
		}
		if current != item {
			return api.Fail(409, "This recording, its progress or its media changed. Review again. Nothing was changed.")
		}
		decided, err := cleanupExists(s, "SELECT 1 FROM recording_retention_decisions WHERE policy_revision=? AND recording_id=? AND kind=? AND ref=?",
			policy.Revision, item.ID, kind, ref)
		if err != nil {
			return err
		}
		if !decided {
			return api.Fail(409, "This recording was already decided. Review the current state again.")
		}
	}
	return nil
}

func parseRetentionSnapshot(row media.Row) ([]retentionSnapshot, error) {
	var values []retentionSnapshot
	serial := scanText(row, "snapshot")
	if json.Unmarshal([]byte(serial), &values) != nil || len(values) < 1 || len(values) > 8 {
		return nil, api.ErrUnproven
	}
	seen := map[string]bool{}
	for _, item := range values {
		if !fileeffects.ValidID(item.ID) || seen[item.ID] || item.Revision < 0 || !retentionOwnerID.MatchString(item.Owner) ||
			(item.Basis != "age" && item.Basis != "completion") || item.BasisAt < 0 ||
			!fileeffects.ValidHash(item.Source) || !fileeffects.ValidHash(item.Progress) {
			return nil, api.ErrUnproven
		}
		seen[item.ID] = true
	}
	canonical, err := jsjson.Marshal(values)
	if err != nil || string(canonical) != serial {
		return nil, api.ErrUnproven
	}
	return values, nil
}

func manualRetentionReview(s *api.Scope, id string) (media.Row, error) {
	row, err := firstRow(s, "SELECT * FROM recording_retention_reviews WHERE kind='manual' AND id=? AND profile_id=? AND account_id=?", id,
		s.Profile.ID, s.Profile.AccountID)
	if err == nil && row == nil {
		err = api.Fail(404, "This review is unavailable.")
	}
	return row, err
}

type retentionReviewItemView struct {
	ID       string `json:"recordingId"`
	Title    string `json:"title"`
	Owner    string `json:"ownerName"`
	Revision int64  `json:"revision"`
	Basis    string `json:"basis"`
	BasisAt  int64  `json:"basisAt"`
}

func retentionReviewView(q recordingQueries, row media.Row) (any, error) {
	items, err := parseRetentionSnapshot(row)
	if err != nil {
		return nil, err
	}
	views := make([]retentionReviewItemView, 0, len(items))
	for _, item := range items {
		owner, err := retentionOwner(q, item.Owner)
		if err != nil {
			return nil, err
		}
		views = append(views, retentionReviewItemView{item.ID, item.Title, retentionOwnerDTO(item.Owner, owner).Name, item.Revision, item.Basis, item.BasisAt})
	}
	return struct {
		ID          any                       `json:"id"`
		Proposal    any                       `json:"proposalId"`
		Revision    any                       `json:"policyRevision"`
		Digest      any                       `json:"digest"`
		Expires     any                       `json:"expiresAt"`
		Items       []retentionReviewItemView `json:"items"`
		Explanation string                    `json:"explanation"`
	}{row["id"].JS(), row["proposal_id"].JS(), row["policy_revision"].JS(), row["digest"].JS(), row["expires_at"].JS(), views, retentionHideText}, nil
}

func retentionHideRow(q recordingQueries, row media.Row) (media.Row, error) {
	if row["lifecycle_review_id"].JS() == nil {
		return nil, nil
	}
	return firstRow(q, "SELECT * FROM recording_lifecycle_reviews WHERE id=?", row["lifecycle_review_id"].JS())
}

func settleRetentionReview(w *api.Writing, row media.Row, operation string) error {
	if row["confirmed_at"].JS() != nil {
		return nil
	}
	items, err := parseRetentionSnapshot(row)
	if err != nil {
		return err
	}
	id, proposal := scanText(row, "id"), scanText(row, "proposal_id")
	revision, now := int64(api.Number(row["policy_revision"].JS())), w.Now()
	if _, err := w.Exec("UPDATE recording_retention_reviews SET state='applied',confirmed_at=?,operation_id=? WHERE id=? AND confirmed_at IS NULL", now, operation, id); err != nil {
		return err
	}
	for _, item := range items {
		if err := writeRetentionDecision(w, revision, item.ID, "hidden", id, now); err != nil {
			return err
		}
		if proposal != "" {
			if _, err := w.Exec("UPDATE recording_retention_proposal_items SET state='hidden',review_id=?,updated_at=? WHERE proposal_id=? AND recording_id=? AND state='pending'",
				id, now, proposal, item.ID); err != nil {
				return err
			}
		}
		if err := writeRetentionAudit(w, "hidden", revision, id, row["proposal_id"].JS(), item.ID, operation, row["profile_id"].JS()); err != nil {
			return err
		}
	}
	if proposal != "" {
		return closeRetentionProposal(w, proposal)
	}
	return nil
}

func settleManualRetention(r *api.Request, id string) error {
	return r.Write(func(w *api.Writing) error {
		if err := retentionAdmin(&w.Scope); err != nil {
			return err
		}
		review, err := manualRetentionReview(&w.Scope, id)
		if err != nil || review["confirmed_at"].JS() != nil {
			return err
		}
		hide, err := retentionHideRow(w, review)
		if err != nil || hide["confirmed_at"].JS() == nil {
			return err
		}
		return settleRetentionReview(w, review, scanText(hide, "operation_id"))
	})
}

type retentionReviewReceipt struct {
	ID        any                    `json:"reviewId"`
	Proposal  any                    `json:"proposalId"`
	Operation lifecycleOperationView `json:"operation"`
	Replayed  bool                   `json:"replayed"`
}

func retentionReceipt(q recordingQueries, row media.Row, replayed bool) (retentionReviewReceipt, error) {
	if row["operation_id"].JS() == nil {
		return retentionReviewReceipt{}, api.Fail(503, "This receipt is unavailable.")
	}
	operation, err := firstRow(q, "SELECT * FROM recording_lifecycle_operations WHERE id=?", row["operation_id"].JS())
	if err != nil {
		return retentionReviewReceipt{}, err
	}
	if operation == nil {
		return retentionReviewReceipt{}, api.Fail(404, "This operation is unavailable.")
	}
	view, err := lifecycleOperationDTO(q, operation)
	return retentionReviewReceipt{row["id"].JS(), row["proposal_id"].JS(), view, replayed}, err
}

func (c *recordingCleanup) retentionReviewByID(r *api.Request, id string) (api.Response, error) {
	var settle bool
	if err := r.Read(func(s *api.Scope) error {
		if err := retentionAdmin(s); err != nil {
			return err
		}
		row, err := manualRetentionReview(s, id)
		if err != nil || row["confirmed_at"].JS() != nil {
			return err
		}
		hide, err := retentionHideRow(s, row)
		settle = hide["confirmed_at"].JS() != nil
		return err
	}); err != nil {
		return api.Response{}, err
	}
	if settle {
		if err := settleManualRetention(r, id); err != nil {
			return api.Response{}, err
		}
	}
	var view any
	err := r.Read(func(s *api.Scope) error {
		if err := retentionAdmin(s); err != nil {
			return err
		}
		row, err := manualRetentionReview(s, id)
		if err != nil {
			return err
		}
		review, err := retentionReviewView(s, row)
		if err != nil {
			return err
		}
		var receipt any
		confirmed := row["confirmed_at"].JS() != nil
		if confirmed {
			receipt, err = retentionReceipt(s, row, true)
			if err != nil {
				return err
			}
		}
		view = struct {
			Review    any  `json:"review"`
			Confirmed bool `json:"confirmed"`
			Expired   bool `json:"expired"`
			Receipt   any  `json:"receipt"`
		}{review, confirmed, !confirmed && api.Number(row["expires_at"].JS()) <= float64(s.Now()), receipt}
		return nil
	})
	return api.JSON(view), err
}

func (c *recordingCleanup) confirmRetentionReview(r *api.Request, id string, input any) (api.Response, error) {
	digest, err := cleanupConfirmDigest(input)
	if err != nil {
		return api.Response{}, api.Fail(400, recordingRetentionFields)
	}
	var proposal, hideID, hideDigest, serial string
	var revision int64
	var replay bool
	if err := r.Write(func(w *api.Writing) error {
		if err := retentionAdmin(&w.Scope); err != nil {
			return err
		}
		row, err := manualRetentionReview(&w.Scope, id)
		if err != nil {
			return err
		}
		if scanText(row, "digest") != digest {
			return api.Fail(409, "This review changed. Review the current state again.")
		}
		if state := scanText(row, "state"); state != "ready" && state != "applied" {
			return api.Fail(409, "This review is no longer current.")
		}
		if row["confirmed_at"].JS() != nil {
			replay = true
			return nil
		}
		hide, err := retentionHideRow(w, row)
		if err != nil {
			return err
		}
		if hide["confirmed_at"].JS() != nil {
			replay = true
			return settleRetentionReview(w, row, scanText(hide, "operation_id"))
		}
		if api.Number(row["expires_at"].JS()) <= float64(w.Now()) {
			return api.Fail(409, "This review expired. Review again.")
		}
		proposal, hideID, hideDigest, serial = scanText(row, "proposal_id"), scanText(row, "lifecycle_review_id"),
			scanText(row, "lifecycle_digest"), scanText(row, "snapshot")
		revision = int64(api.Number(row["policy_revision"].JS()))
		_, err = w.Exec("UPDATE recording_retention_reviews SET attempted_at=COALESCE(attempted_at,?) WHERE id=? AND confirmed_at IS NULL", w.Now(), id)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	if !replay {
		effect, effectErr := c.confirmLifecycleReviewWith(r, "hide", hideID, hideDigest, func(s *api.Scope) error {
			return c.checkManualRetention(s, id, proposal, serial, revision)
		})
		if effectErr != nil {
			var committed bool
			if err := r.Read(func(s *api.Scope) error {
				hide, err := firstRow(s, "SELECT confirmed_at FROM recording_lifecycle_reviews WHERE id=?", hideID)
				committed = hide["confirmed_at"].JS() != nil
				return err
			}); err != nil || !committed {
				return api.Response{}, effectErr
			}
			replay = true
		}
		if receipt, ok := effect.Body.(lifecycleReceiptView); ok && receipt.Replayed {
			replay = true
		}
		if err := settleManualRetention(r, id); err != nil {
			return api.Response{}, err
		}
	}
	var view retentionReviewReceipt
	err = r.Read(func(s *api.Scope) error {
		if err := retentionAdmin(s); err != nil {
			return err
		}
		row, err := manualRetentionReview(s, id)
		if err != nil {
			return err
		}
		view, err = retentionReceipt(s, row, replay)
		return err
	})
	return api.JSON(view), err
}

func (c *recordingCleanup) checkManualRetention(s *api.Scope, id, proposal, serial string, revision int64) error {
	if err := retentionAdmin(s); err != nil {
		return err
	}
	review, err := manualRetentionReview(s, id)
	if err != nil {
		return err
	}
	if scanText(review, "snapshot") != serial || scanText(review, "state") != "ready" ||
		scanText(review, "proposal_id") != proposal || int64(api.Number(review["policy_revision"].JS())) != revision {
		return api.Fail(409, "This review is no longer current.")
	}
	policy, err := c.activeRetention(s, revision)
	if err != nil {
		return err
	}
	list, err := rawRetentionProposal(s, proposal)
	if err != nil || scanText(list, "state") != "pending" || int64(api.Number(list["policy_revision"].JS())) != revision {
		return api.Fail(409, "This proposal changed. Review the current state again. Nothing was changed.")
	}
	items, err := parseRetentionSnapshot(review)
	if err != nil {
		return err
	}
	for _, item := range items {
		pending, err := cleanupExists(s, "SELECT 1 FROM recording_retention_proposal_items WHERE proposal_id=? AND recording_id=? AND state='pending'", proposal, item.ID)
		if err != nil {
			return err
		}
		if !pending {
			return api.Fail(409, "A recording in this review was already decided. Nothing was changed.")
		}
	}
	return c.verifyRetentionSnapshots(s, policy, items, "proposed", proposal)
}
