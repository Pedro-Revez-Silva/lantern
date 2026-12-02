package routes

import (
	"context"
	"fmt"
	"strings"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

const orphanPurgeEnable = "Turning on permanent removal lets an unrestricted native administrator review deleting exact private files that orphan staging already moved out of the archive, once they have stayed recoverable for the whole recovery window. Each removal is its own review. Removed files cannot be recovered by Lantern, recovery or a backup restore. Nothing runs automatically, and orphan staging, recording hide and other automation stay as they are. Stop every older Lantern server process using this archive first."
const orphanPurgeDisable = "Turning off permanent removal stops new removal reviews and any removal not yet permitted. Private files stay in private storage and can still be returned through their staging’s reviewed recovery. Nothing already removed comes back."

var orphanPurgeReasonText = map[string]string{
	"policy-off":                 "Permanent removal of staged orphan media is off.",
	"policy-paused":              "Permanent removal is paused because its administrator, the archive, orphan staging or recording media actions changed. It never resumes on its own; review turning it on again.",
	"staging-off":                "Orphan staging must be on first.",
	"lifecycle-off":              "Recording media actions (hide and recovery) must be on first.",
	"server-draining":            "This server is still closing older recording players. Try again shortly.",
	"storage-unconfigured":       "No recording archive is configured.",
	"orphan-reconcile-required":  "The archive needs an orphan reconciliation first.",
	"reconcile-required":         "Permanent removal of staged orphan media needs reconciliation first.",
	"removal-reconcile-required": "The recording archive needs reconciliation in recording permanent removal first.",
}

func orphanPurgeRefusal(reasons []string) string {
	explanation := make([]string, 0, len(reasons))
	for _, reason := range reasons {
		explanation = append(explanation, orphanPurgeReasonText[reason])
	}
	return strings.Join(explanation, " ") + " Nothing was changed."
}

type orphanPurgePolicyView struct {
	State      string  `json:"state"`
	Revision   int64   `json:"revision"`
	WindowDays float64 `json:"windowDays"`
	ChangedAt  any     `json:"changedAt"`
	Reason     any     `json:"reason"`
}

type orphanPurgePolicyPreview struct {
	ID          string  `json:"id"`
	Action      string  `json:"action"`
	Revision    int64   `json:"revision"`
	WindowDays  float64 `json:"windowDays"`
	Digest      string  `json:"digest"`
	ExpiresAt   int64   `json:"expiresAt"`
	Explanation string  `json:"explanation"`
}

type orphanPurgePolicyReceipt struct {
	Action          string                `json:"action"`
	AppliedRevision int64                 `json:"appliedRevision"`
	Replayed        bool                  `json:"replayed"`
	Superseded      bool                  `json:"superseded"`
	Policy          orphanPurgePolicyView `json:"policy"`
}

type orphanPurgePolicyFacts struct {
	Revision   int64   `json:"revision"`
	WindowDays float64 `json:"windowDays"`
	Staging    int64   `json:"staging"`
	Lifecycle  int64   `json:"lifecycle"`
	Storage    string  `json:"storage"`
}

func orphanPurgePolicyRow(q recordingQueries) (media.Row, error) {
	row, err := orphanOptionalRow(q, "recording_orphan_purge_policy", "SELECT * FROM recording_orphan_purge_policy WHERE id='recordings'")
	if row == nil || err != nil {
		return row, err
	}
	version, err := firstRow(q, "SELECT value FROM settings WHERE key='recording_orphan_purge_schema'")
	if err == nil && version != nil && version["value"].JS() != "1" {
		err = api.Fail(503, "Orphan media removal data was written by a different Lantern version. Nothing was changed.")
	}
	return row, err
}

func orphanPurgeWindow(row media.Row) float64 {
	if row == nil {
		return 7
	}
	return api.Number(row["window_days"].JS())
}

func orphanPurgePolicyDTO(row media.Row) orphanPurgePolicyView {
	return orphanPurgePolicyView{policyState(row), policyRevision(row), orphanPurgeWindow(row), row["updated_at"].JS(), row["reason"].JS()}
}

func (c *recordingCleanup) orphanStagingRevision(q recordingQueries) (int64, error) {
	row, err := orphanPolicyRow(q)
	if err != nil || policyState(row) != "active" {
		return -1, err
	}
	loss, err := c.observeOrphanPolicy(q, row)
	if err != nil || loss.Reason != "" {
		return -1, err
	}
	return policyRevision(row), nil
}

func (c *recordingCleanup) observeOrphanPurgePolicy(q recordingQueries, row media.Row) (retentionPause, error) {
	if policyState(row) != "active" {
		return retentionPause{}, nil
	}
	c.mu.Lock()
	pending := c.orphanPurgePause
	c.mu.Unlock()
	if pending.Revision == policyRevision(row) && pending.Reason != "" {
		return pending, nil
	}
	reason, err := c.orphanPurgePolicyLoss(q, row)
	pending = retentionPause{policyRevision(row), reason}
	if err == nil && reason != "" {
		c.mu.Lock()
		if c.orphanPurgePause.Reason == "" || c.orphanPurgePause.Revision <= pending.Revision {
			c.orphanPurgePause = pending
		}
		c.mu.Unlock()
	}
	return pending, err
}

func (c *recordingCleanup) orphanPurgePolicyLoss(q recordingQueries, row media.Row) (string, error) {
	eligible, err := lifecycleEligible(q, scanText(row, "profile_id"), scanText(row, "account_id"))
	if err != nil {
		return "", err
	}
	if !eligible {
		return "administrator-changed", nil
	}
	storage, err := c.archiveFingerprint(q)
	if err != nil {
		return "", err
	}
	if c.root == "" || storage != scanText(row, "storage") {
		return "storage-changed", nil
	}
	staging, err := c.orphanStagingRevision(q)
	if err != nil {
		return "", err
	}
	if staging < 0 || float64(staging) != row["staging_revision"].JS() {
		return "staging-changed", nil
	}
	life, err := lifecyclePolicyRow(q)
	if err != nil {
		return "", err
	}
	if state := policyState(life); state != "active" && state != "draining" {
		return "lifecycle-changed", nil
	}
	return "", nil
}

func (c *recordingCleanup) pauseOrphanPurgePolicy(ctx context.Context, k *api.Kernel) error {
	var observed retentionPause
	if err := k.BackgroundRead(ctx, func(b *api.Background) error {
		row, err := orphanPurgePolicyRow(b)
		if err != nil {
			return err
		}
		observed, err = c.observeOrphanPurgePolicy(b, row)
		return err
	}); err != nil || observed.Reason == "" {
		return err
	}
	err := k.BackgroundWrite(ctx, func(b *api.Background) error {
		row, err := orphanPurgePolicyRow(b)
		if err != nil || policyState(row) != "active" || policyRevision(row) != observed.Revision {
			return err
		}
		next := observed.Revision + 1
		if _, err := b.Exec("UPDATE recording_orphan_purge_policy SET state='paused',revision=?,reason=?,updated_at=? WHERE id='recordings'",
			next, observed.Reason, b.Now()); err != nil {
			return err
		}
		_, err = b.Exec("INSERT INTO recording_orphan_purge_policy_events VALUES (?,?,'paused',NULL,NULL,'paused',?,?,?)",
			newID(), next, orphanPurgeWindow(row), observed.Reason, b.Now())
		return err
	})
	if err == nil {
		c.mu.Lock()
		if c.orphanPurgePause == observed {
			c.orphanPurgePause = retentionPause{}
		}
		c.mu.Unlock()
	}
	return err
}

func (c *recordingCleanup) settleOrphanPurgePolicy(r *api.Request) error {
	if err := c.settleOrphanPolicy(r); err != nil {
		return err
	}
	return c.pauseOrphanPurgePolicy(r.Context(), r.Kernel())
}

func (c *recordingCleanup) orphanPurgeFacts(q recordingQueries, row media.Row) (orphanPurgePolicyFacts, error) {
	facts := orphanPurgePolicyFacts{Revision: policyRevision(row), WindowDays: orphanPurgeWindow(row)}
	var err error
	facts.Staging, err = c.orphanStagingRevision(q)
	if err != nil {
		return facts, err
	}
	facts.Lifecycle, err = c.purgeLifecycleRevision(q)
	if err != nil {
		return facts, err
	}
	facts.Storage, err = c.archiveFingerprint(q)
	return facts, err
}

func (c *recordingCleanup) orphanPurgeDependencies(q recordingQueries) ([]string, error) {
	reasons := []string{}
	staging, err := c.orphanStagingRevision(q)
	if err != nil {
		return nil, err
	}
	if staging < 0 {
		reasons = append(reasons, "staging-off")
	}
	life, err := lifecyclePolicyRow(q)
	if err != nil {
		return nil, err
	}
	if state := policyState(life); state != "active" && state != "draining" {
		reasons = append(reasons, "lifecycle-off")
	} else if state != "active" || c.cutoverState() != "complete" {
		reasons = append(reasons, "server-draining")
	}
	id, err := firstRow(q, "SELECT value FROM settings WHERE key='recording_storage_id'")
	if err != nil {
		return nil, err
	}
	if c.root == "" || !fileeffects.ValidID(scanText(id, "value")) {
		reasons = append(reasons, "storage-unconfigured")
	}
	reconcile, err := c.orphanReconcileStatus(q)
	if err != nil {
		return nil, err
	}
	if reconcile.Required {
		reasons = append(reasons, "orphan-reconcile-required")
	}
	purge, err := c.orphanPurgeReconcileStatus(q)
	if err != nil {
		return nil, err
	}
	if purge.Required {
		reasons = append(reasons, "reconcile-required")
	}
	restored, err := purgeRestored(q)
	if restored {
		reasons = append(reasons, "removal-reconcile-required")
	}
	return reasons, err
}

func (c *recordingCleanup) orphanPurgeReasons(q recordingQueries, row media.Row) ([]string, error) {
	reasons := []string{}
	switch policyState(row) {
	case "off":
		reasons = append(reasons, "policy-off")
	case "paused":
		reasons = append(reasons, "policy-paused")
	case "active":
		observed, err := c.observeOrphanPurgePolicy(q, row)
		if err != nil {
			return nil, err
		}
		if observed.Reason != "" {
			reasons = append(reasons, "policy-paused")
		}
	}
	dep, err := c.orphanPurgeDependencies(q)
	return append(reasons, dep...), err
}

func (c *recordingCleanup) checkOrphanPurgePolicyAction(q recordingQueries, row media.Row, action string) error {
	if action == "disable" {
		if policyState(row) == "off" {
			return api.Fail(409, "Permanent removal is already off.")
		}
		return nil
	}
	if policyState(row) == "active" {
		return api.Fail(409, "Permanent removal is already on.")
	}
	reasons, err := c.orphanPurgeDependencies(q)
	if err == nil && len(reasons) > 0 {
		err = api.Fail(409, "Permanent removal cannot be turned on. "+orphanPurgeRefusal(reasons))
	}
	return err
}

func orphanPurgePendingReviews(w *api.Writing) error {
	for _, table := range []string{"recording_orphan_purge_policy_previews", "recording_orphan_purge_reviews"} {
		if _, err := w.Exec("DELETE FROM "+table+" WHERE confirmed_at IS NULL AND expires_at<=?", w.Now()); err != nil {
			return err
		}
	}
	var count int
	err := w.QueryRow(`SELECT
		(SELECT COUNT(*) FROM recording_orphan_purge_policy_previews WHERE profile_id=? AND confirmed_at IS NULL) +
		(SELECT COUNT(*) FROM recording_orphan_purge_reviews WHERE profile_id=? AND confirmed_at IS NULL)`, w.Profile.ID, w.Profile.ID).Scan(&count)
	if err == nil && count >= 20 {
		err = api.Fail(429, "Finish or wait for an existing removal review before creating another.")
	}
	return err
}

func (c *recordingCleanup) previewOrphanPurgePolicy(r *api.Request, input *jsjson.Object) (api.Response, error) {
	action, _ := cleanupField(input, "action").(string)
	expected, ok := cleanupRevision(cleanupField(input, "expectedRevision"))
	days := float64(7)
	raw, hasDays := input.Get("windowDays")
	if !ok || (action != "enable" && action != "disable") || input.Len() > 3 || !hasDays && input.Len() != 2 {
		return api.Response{}, api.Fail(400, orphanPurgeFields)
	}
	if hasDays {
		parsedDays, valid := cleanupRevision(raw)
		if !valid || parsedDays < 1 || parsedDays > 365 {
			return api.Response{}, api.Fail(400, orphanPurgeFields)
		}
		days = float64(parsedDays)
	}
	if err := c.settleOrphanPurgePolicy(r); err != nil {
		return api.Response{}, err
	}
	var key, digest string
	var expires int64
	err := r.Write(func(w *api.Writing) error {
		if err := recordingAdmin(&w.Scope); err != nil {
			return err
		}
		row, err := orphanPurgePolicyRow(w)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(503, "Orphan media removal settings are unavailable.")
		}
		if policyRevision(row) != expected {
			return api.Fail(409, "Removal settings changed. Review the current state again.")
		}
		if err := c.checkOrphanPurgePolicyAction(w, row, action); err != nil {
			return err
		}
		if err := orphanPurgePendingReviews(w); err != nil {
			return err
		}
		facts, err := c.orphanPurgeFacts(w, row)
		if err != nil {
			return err
		}
		var stage, life, archive any
		if facts.Staging >= 0 {
			stage = facts.Staging
		}
		if facts.Lifecycle >= 0 {
			life = facts.Lifecycle
		}
		id, err := firstRow(w, "SELECT value FROM settings WHERE key='recording_storage_id'")
		if err != nil {
			return err
		}
		if value := scanText(id, "value"); fileeffects.ValidID(value) {
			archive = value
		}
		if action == "disable" {
			days = facts.WindowDays
		}
		at := w.Now()
		key, expires = newID(), at+recordingCleanupReviewMs
		proof := jsjson.NewObject()
		proof.Set("key", key)
		proof.Set("actor", w.Profile.ID)
		proof.Set("account", w.Profile.AccountID)
		proof.Set("action", action)
		proof.Set("revision", expected)
		proof.Set("windowDays", days)
		proof.Set("staging", stage)
		proof.Set("lifecycle", life)
		proof.Set("storage", facts.Storage)
		proof.Set("archive", archive)
		proof.Set("at", at)
		digest, err = cleanupDigest(proof)
		if err != nil {
			return err
		}
		_, err = w.Exec("INSERT INTO recording_orphan_purge_policy_previews VALUES (?,?,?,?,?,?,?,?,?,?,NULL,NULL)",
			key, w.Profile.ID, w.Profile.AccountID, action, expected, days, stage, digest, at, expires)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	explanation := orphanPurgeDisable
	if action == "enable" {
		explanation = fmt.Sprintf("%s Recovery window: %s day%s after staging.", orphanPurgeEnable, api.JSString(days), purgePlural(int(days)))
	}
	result := orphanPurgePolicyPreview{key, action, expected, days, digest, expires, explanation}
	return purgeResponse(201, result, nil)
}

func (c *recordingCleanup) confirmOrphanPurgePolicy(r *api.Request, id, digest string) (api.Response, error) {
	if err := c.settleOrphanPurgePolicy(r); err != nil {
		return api.Response{}, err
	}
	var out orphanPurgePolicyReceipt
	err := r.Write(func(w *api.Writing) error {
		if err := recordingAdmin(&w.Scope); err != nil {
			return err
		}
		row, err := orphanPurgePolicyRow(w)
		if err != nil {
			return err
		}
		preview, err := orphanOptionalRow(w, "recording_orphan_purge_policy_previews", "SELECT * FROM recording_orphan_purge_policy_previews WHERE id=? AND profile_id=? AND account_id=?", id, w.Profile.ID, w.Profile.AccountID)
		if err != nil {
			return err
		}
		if row == nil || preview == nil {
			return api.Fail(404, "This settings review is unavailable.")
		}
		if preview["digest"].JS() != digest {
			return api.Fail(409, "This settings review changed. Review again.")
		}
		out.Action = scanText(preview, "action")
		if preview["confirmed_at"].JS() != nil {
			out.Replayed = true
			out.AppliedRevision = int64(api.Number(preview["applied_revision"].JS()))
			return nil
		}
		at := w.Now()
		if api.Number(preview["expires_at"].JS()) <= float64(at) {
			return api.Fail(409, "This settings review expired. Review again.")
		}
		if policyRevision(row) != policyRevision(preview) {
			return api.Fail(409, "Removal settings changed after this review. Review again.")
		}
		if err := c.checkOrphanPurgePolicyAction(w, row, out.Action); err != nil {
			return err
		}
		facts, err := c.orphanPurgeFacts(w, row)
		if err != nil {
			return err
		}
		var stage any
		if facts.Staging >= 0 {
			stage = facts.Staging
		}
		state := "off"
		if out.Action == "enable" {
			if float64(facts.Staging) != preview["staging_revision"].JS() {
				return api.Fail(409, "Orphan staging changed after this review. Review again.")
			}
			state = "active"
		}
		revision, window := facts.Revision+1, orphanPurgeWindow(preview)
		if _, err := w.Exec("UPDATE recording_orphan_purge_policy SET state=?,revision=?,window_days=?,profile_id=?,account_id=?,storage=?,staging_revision=?,reason=?,updated_at=? WHERE id='recordings'",
			state, revision, window, w.Profile.ID, w.Profile.AccountID, facts.Storage, stage, out.Action, at); err != nil {
			return err
		}
		if _, err := w.Exec("INSERT INTO recording_orphan_purge_policy_events VALUES (?,?,?,?,?,?,?,?,?)", newID(), revision, out.Action,
			w.Profile.ID, w.Profile.AccountID, state, window, out.Action, at); err != nil {
			return err
		}
		out.AppliedRevision = revision
		_, err = w.Exec("UPDATE recording_orphan_purge_policy_previews SET confirmed_at=?,applied_revision=? WHERE id=?", at, revision, id)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	err = r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		row, err := orphanPurgePolicyRow(s)
		out.Policy = orphanPurgePolicyDTO(row)
		out.Superseded = out.Policy.Revision != out.AppliedRevision
		return err
	})
	return purgeResponse(200, out, err)
}
