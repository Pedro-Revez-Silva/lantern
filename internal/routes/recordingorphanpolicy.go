package routes

import (
	"strings"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

const orphanPolicyPath = "manage/recording-orphans/policy-previews"
const orphanFields = "Check the orphan media fields."

func orphanPolicyInput(r *api.Request) (*jsjson.Object, error) {
	input, err := r.ReadStrictJSON(recordingCleanupFields)
	if err != nil {
		return nil, err
	}
	if err := r.Read(recordingAdmin); err != nil {
		return nil, err
	}
	obj, ok := input.(*jsjson.Object)
	if !ok {
		return nil, api.Fail(400, orphanFields)
	}
	if hashes, ok := cleanupField(obj, "hashes").([]any); ok && len(hashes) > 8 {
		return nil, api.Fail(400, "Choose 1 to 8 distinct orphan media ids.")
	}
	if obj.Len() != 2 {
		return nil, api.Fail(400, orphanFields)
	}
	return obj, nil
}

func (c *recordingCleanup) orphanPolicyPrerequisites(q recordingQueries, action, state string) error {
	if action == "disable" && state == "off" {
		return api.Fail(409, "Orphan staging is already off.")
	}
	if action == "disable" {
		return nil
	}
	if state == "active" {
		return api.Fail(409, "Orphan staging is already on.")
	}
	life, err := lifecyclePolicyRow(q)
	if err != nil {
		return err
	}
	reasons := []string{}
	if current := policyState(life); current != "active" && current != "draining" {
		reasons = append(reasons, "Recording media actions (hide and recovery) must be on first.")
	} else if current != "active" || c.cutoverState() != "complete" {
		reasons = append(reasons, "This server is still closing older recording players. Try again shortly.")
	}
	reconcile, err := c.orphanReconcileStatus(q)
	if err != nil {
		return err
	}
	archive, err := c.orphanArchiveReasons(q, reconcile)
	if err != nil {
		return err
	}
	for _, reason := range archive {
		text := map[string]string{
			"storage-unconfigured":       "No recording archive is configured.",
			"reconcile-required":         "The archive needs an orphan reconciliation first.",
			"removal-reconcile-required": "The recording archive needs reconciliation in recording permanent removal first.",
		}
		reasons = append(reasons, text[reason])
	}
	if len(reasons) > 0 {
		return api.Fail(409, "Orphan staging cannot be turned on. "+strings.Join(reasons, " ")+" Nothing was changed.")
	}
	return nil
}

func orphanReviewLimit(w *api.Writing) error {
	for _, table := range []string{"recording_orphan_policy_previews", "recording_orphan_reviews"} {
		if _, err := w.Exec("DELETE FROM "+table+" WHERE confirmed_at IS NULL AND expires_at<=?", w.Now()); err != nil {
			return err
		}
	}
	var count int
	err := w.QueryRow(`SELECT (SELECT COUNT(*) FROM recording_orphan_policy_previews WHERE profile_id=? AND confirmed_at IS NULL)
		+ (SELECT COUNT(*) FROM recording_orphan_reviews WHERE profile_id=? AND confirmed_at IS NULL)`, w.Profile.ID, w.Profile.ID).Scan(&count)
	if err == nil && count >= 20 {
		return api.Fail(429, "Finish or wait for an existing orphan review before creating another.")
	}
	return err
}

func (c *recordingCleanup) settleOrphanPolicy(r *api.Request) error {
	if err := c.pauseLifecycle(r.Context(), r.Kernel()); err != nil {
		return err
	}
	if err := c.resumeLifecycle(r.Context(), r.Kernel()); err != nil {
		return err
	}
	return c.pauseOrphanPolicy(r.Context(), r.Kernel())
}

func (c *recordingCleanup) previewOrphanPolicy(r *api.Request) (api.Response, error) {
	input, err := orphanPolicyInput(r)
	if err != nil {
		return api.Response{}, err
	}
	action, _ := cleanupField(input, "action").(string)
	expected, ok := cleanupRevision(cleanupField(input, "expectedRevision"))
	if !ok || (action != "enable" && action != "disable") {
		return api.Response{}, api.Fail(400, orphanFields)
	}
	if err := c.settleOrphanPolicy(r); err != nil {
		return api.Response{}, err
	}
	var key, digest string
	var expires int64
	err = r.Write(func(w *api.Writing) error {
		if err := recordingAdmin(&w.Scope); err != nil {
			return err
		}
		row, err := orphanPolicyRow(w)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(503, "Orphan media settings are unavailable.")
		}
		if policyRevision(row) != expected {
			return api.Fail(409, "Orphan staging settings changed. Review the current state again.")
		}
		if err := c.orphanPolicyPrerequisites(w, action, policyState(row)); err != nil {
			return err
		}
		if err := orphanReviewLimit(w); err != nil {
			return err
		}
		storage, err := c.archiveFingerprint(w)
		if err != nil {
			return err
		}
		now := w.Now()
		key, expires = newID(), now+recordingCleanupReviewMs
		digest, err = cleanupDigest(struct {
			Key      string `json:"key"`
			Actor    string `json:"actor"`
			Account  string `json:"account"`
			Action   string `json:"action"`
			Expected int64  `json:"expectedRevision"`
			Storage  string `json:"storage"`
			At       int64  `json:"at"`
		}{key, w.Profile.ID, w.Profile.AccountID, action, expected, storage, now})
		if err != nil {
			return err
		}
		_, err = w.Exec("INSERT INTO recording_orphan_policy_previews VALUES (?,?,?,?,?,?,?,?,NULL,NULL)",
			key, w.Profile.ID, w.Profile.AccountID, action, expected, digest, now, expires)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	explanation := orphanDisableExplanation
	if action == "enable" {
		explanation = orphanEnableExplanation
	}
	preview := lifecyclePolicyPreview{key, action, expected, digest, expires, explanation}
	return purgeResponse(201, preview, nil)
}

func (c *recordingCleanup) confirmOrphanPolicy(r *api.Request) (api.Response, error) {
	id := r.Param("review")
	if !fileeffects.ValidID(id) {
		return api.Response{}, api.Fail(404, "Unknown orphan media endpoint.")
	}
	input, err := orphanPolicyInput(r)
	if err != nil {
		return api.Response{}, err
	}
	digest, err := cleanupConfirmDigest(input)
	if err != nil {
		return api.Response{}, api.Fail(400, orphanFields)
	}
	if err := c.settleOrphanPolicy(r); err != nil {
		return api.Response{}, err
	}
	var action string
	var replay bool
	var revision int64
	if err := r.Write(func(w *api.Writing) error {
		if err := recordingAdmin(&w.Scope); err != nil {
			return err
		}
		preview, err := orphanOptionalRow(w, "recording_orphan_policy_previews",
			"SELECT * FROM recording_orphan_policy_previews WHERE id=? AND profile_id=? AND account_id=?", id, w.Profile.ID, w.Profile.AccountID)
		if err != nil {
			return err
		}
		if preview == nil {
			return api.Fail(404, "This settings review is unavailable.")
		}
		if scanText(preview, "digest") != digest {
			return api.Fail(409, "This settings review changed. Review again.")
		}
		action = scanText(preview, "action")
		if preview["confirmed_at"].JS() != nil {
			replay = true
			revision = int64(api.Number(preview["applied_revision"].JS()))
			return nil
		}
		now := w.Now()
		if api.Number(preview["expires_at"].JS()) <= float64(now) {
			return api.Fail(409, "This settings review expired. Review again.")
		}
		row, err := orphanPolicyRow(w)
		if err != nil {
			return err
		}
		if row == nil || policyRevision(row) != policyRevision(preview) {
			return api.Fail(409, "Orphan staging settings changed after this review. Review again.")
		}
		if err := c.orphanPolicyPrerequisites(w, action, policyState(row)); err != nil {
			return err
		}
		storage, err := c.archiveFingerprint(w)
		if err != nil {
			return err
		}
		revision = policyRevision(row) + 1
		state := "off"
		if action == "enable" {
			state = "active"
		}
		if _, err := w.Exec("UPDATE recording_orphan_policy SET state=?,revision=?,profile_id=?,account_id=?,storage=?,reason=?,updated_at=? WHERE id='recordings'",
			state, revision, w.Profile.ID, w.Profile.AccountID, storage, action, now); err != nil {
			return err
		}
		if _, err := w.Exec("INSERT INTO recording_orphan_policy_events VALUES (?,?,?,?,?,?,?,?)", newID(), revision, action,
			w.Profile.ID, w.Profile.AccountID, state, action, now); err != nil {
			return err
		}
		_, err = w.Exec("UPDATE recording_orphan_policy_previews SET confirmed_at=?,applied_revision=? WHERE id=?", now, revision, id)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	if err := c.pauseOrphanPolicy(r.Context(), r.Kernel()); err != nil {
		return api.Response{}, err
	}
	var view orphanPolicyView
	err = r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		row, err := orphanPolicyRow(s)
		view = showOrphanPolicy(row)
		return err
	})
	return api.JSON(struct {
		Action     string           `json:"action"`
		Revision   int64            `json:"appliedRevision"`
		Replayed   bool             `json:"replayed"`
		Superseded bool             `json:"superseded"`
		Policy     orphanPolicyView `json:"policy"`
	}{action, revision, replay, view.Revision != revision, view}), err
}

func showOrphanPolicy(row media.Row) orphanPolicyView {
	return orphanPolicyView{policyState(row), policyRevision(row), row["updated_at"].JS(), row["reason"].JS()}
}
