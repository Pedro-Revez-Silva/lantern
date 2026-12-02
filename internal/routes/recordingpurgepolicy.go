package routes

import (
	"fmt"
	"math"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

const (
	purgeFields       = "Check the recording removal fields."
	purgeDay          = 86400000
	purgeDefaultDwell = 7 * purgeDay
	purgeEnable       = "Turning on permanent removal lets an unrestricted native administrator review deleting the generated media of recordings that have stayed hidden for at least the minimum time. Each removal is its own review. Nothing is removed automatically, permanent keeps always block removal, and media shared with any other recording is kept. Recording history, positions and episode links stay."
	purgeDisable      = "Turning off permanent removal stops new removals and continuations. Hidden recordings stay hidden and can still be recovered. Removals that already happened are not undone."
)

type purgePolicyView struct {
	State     string  `json:"state"`
	Revision  int64   `json:"revision"`
	DwellDays float64 `json:"dwellDays"`
	ChangedAt any     `json:"changedAt"`
	Reason    any     `json:"reason"`
}

type purgePolicyPreview struct {
	ID          string  `json:"id"`
	Action      string  `json:"action"`
	Revision    int64   `json:"revision"`
	DwellDays   float64 `json:"dwellDays"`
	Digest      string  `json:"digest"`
	ExpiresAt   int64   `json:"expiresAt"`
	Explanation string  `json:"explanation"`
}

type purgePolicyReceipt struct {
	Action          string          `json:"action"`
	AppliedRevision int64           `json:"appliedRevision"`
	Replayed        bool            `json:"replayed"`
	Superseded      bool            `json:"superseded"`
	Policy          purgePolicyView `json:"policy"`
}

func purgePolicyRow(q recordingQueries) (media.Row, error) {
	row, err := orphanOptionalRow(q, "recording_purge_policy", "SELECT * FROM recording_purge_policy WHERE id='recordings'")
	if row == nil || err != nil {
		return row, err
	}
	version, err := firstRow(q, "SELECT value FROM settings WHERE key='recording_purge_schema'")
	if err == nil && version != nil && version["value"].JS() != "1" {
		err = api.Fail(503, "Recording removal data was written by a different Lantern version. Nothing was changed.")
	}
	return row, err
}

func checkStoredPurgeDwell(row media.Row) error {
	if row != nil {
		dwell, numeric := row["dwell_ms"].JS().(float64)
		if !numeric || math.IsNaN(dwell) || math.IsInf(dwell, 0) {
			return api.Fail(503, "Recording removal settings are unreadable. Nothing was changed.")
		}
	}
	return nil
}

func purgeDwell(row media.Row) float64 {
	if row["dwell_ms"].IsNull() {
		return purgeDefaultDwell
	}
	return api.Number(row["dwell_ms"].JS())
}

func purgePolicyDTO(row media.Row) purgePolicyView {
	return purgePolicyView{policyState(row), policyRevision(row), api.MathRound(purgeDwell(row) / purgeDay), row["updated_at"].JS(), row["reason"].JS()}
}

func (c *recordingCleanup) purgeLifecycleRevision(q recordingQueries) (int64, error) {
	row, err := lifecyclePolicyRow(q)
	if err != nil || policyState(row) != "active" || c.cutoverState() != "complete" {
		return -1, err
	}
	return policyRevision(row), nil
}

func purgePolicyEligible(q recordingQueries, row media.Row) (bool, error) {
	return lifecycleEligible(q, scanText(row, "profile_id"), scanText(row, "account_id"))
}

func purgePolicyIsOrphaned(q recordingQueries, row media.Row) (bool, error) {
	if policyState(row) != "active" {
		return false, nil
	}
	eligible, err := purgePolicyEligible(q, row)
	return !eligible, err
}

func (c *recordingCleanup) settlePurgePolicy(r *api.Request) error {
	if err := c.prepareLifecycle(r); err != nil {
		return err
	}
	var orphaned bool
	if err := r.Read(func(s *api.Scope) error {
		row, err := purgePolicyRow(s)
		if err == nil {
			orphaned, err = purgePolicyIsOrphaned(s, row)
		}
		return err
	}); err != nil || !orphaned {
		return err
	}
	return r.Write(func(w *api.Writing) error {
		if err := recordingAdmin(&w.Scope); err != nil {
			return err
		}
		row, err := purgePolicyRow(w)
		if err != nil {
			return err
		}
		orphaned, err := purgePolicyIsOrphaned(w, row)
		if err != nil || !orphaned {
			return err
		}
		revision, now := policyRevision(row)+1, w.Now()
		if _, err := w.Exec("UPDATE recording_purge_policy SET state='paused',revision=?,reason='administrator-changed',updated_at=? WHERE id='recordings'", revision, now); err != nil {
			return err
		}
		_, err = w.Exec("INSERT INTO recording_purge_policy_events VALUES (?,?,'paused',NULL,NULL,'paused',?,'administrator-changed',?)", newID(), revision, row["dwell_ms"].JS(), now)
		return err
	})
}

func (c *recordingCleanup) purgePolicyReasons(q recordingQueries, row media.Row) ([]string, error) {
	reasons := []string{}
	switch policyState(row) {
	case "off":
		reasons = append(reasons, "policy-off")
	case "paused":
		reasons = append(reasons, "policy-paused")
	case "active":
		orphaned, err := purgePolicyIsOrphaned(q, row)
		if err != nil {
			return nil, err
		}
		if orphaned {
			reasons = append(reasons, "policy-paused")
		}
	}
	if row == nil {
		return reasons, nil
	}
	revision, err := c.purgeLifecycleRevision(q)
	if revision < 0 {
		reasons = append(reasons, "lifecycle-off")
	}
	return reasons, err
}

func (c *recordingCleanup) checkPurgePolicyAction(q recordingQueries, row media.Row, action string, confirmation bool) error {
	unavailable := api.Fail(409, "Permanent removal cannot be turned on. Recording media actions must be on first.")
	if action == "enable" {
		if policyState(row) == "active" {
			if confirmation {
				return unavailable
			}
			return api.Fail(409, "Permanent removal is already on.")
		}
		revision, err := c.purgeLifecycleRevision(q)
		if err != nil {
			return err
		}
		if revision < 0 {
			return unavailable
		}
	} else if policyState(row) == "off" {
		return api.Fail(409, "Permanent removal is already off.")
	}
	return nil
}

func purgePendingReviews(w *api.Writing) error {
	for _, table := range []string{"recording_purge_policy_previews", "recording_purge_reviews"} {
		if _, err := w.Exec("DELETE FROM "+table+" WHERE confirmed_at IS NULL AND expires_at<=?", w.Now()); err != nil {
			return err
		}
	}
	var count int
	err := w.QueryRow(`SELECT
	  (SELECT COUNT(*) FROM recording_purge_policy_previews WHERE profile_id=? AND confirmed_at IS NULL) +
	  (SELECT COUNT(*) FROM recording_purge_reviews WHERE profile_id=? AND confirmed_at IS NULL)`, w.Profile.ID, w.Profile.ID).Scan(&count)
	if err == nil && count >= 20 {
		err = api.Fail(429, "Finish or wait for an existing removal review before creating another.")
	}
	return err
}

func (c *recordingCleanup) previewPurgePolicy(r *api.Request, input any) (api.Response, error) {
	obj, ok := input.(*jsjson.Object)
	invalid := api.Fail(400, purgeFields)
	if !ok {
		return api.Response{}, invalid
	}
	action, _ := cleanupField(obj, "action").(string)
	expected, ok := cleanupRevision(cleanupField(obj, "expectedRevision"))
	days := int64(7)
	rawDays, hasDays := obj.Get("dwellDays")
	if !ok || (action != "enable" && action != "disable") || obj.Len() > 3 || (!hasDays && obj.Len() != 2) {
		return api.Response{}, invalid
	}
	if hasDays {
		days, ok = cleanupRevision(rawDays)
		if !ok || days < 1 || days > 365 || action != "enable" {
			return api.Response{}, invalid
		}
	}
	if err := c.settlePurgePolicy(r); err != nil {
		return api.Response{}, err
	}
	var key, digest string
	var dwell any
	var expires int64
	err := r.Write(func(w *api.Writing) error {
		if err := recordingAdmin(&w.Scope); err != nil {
			return err
		}
		row, err := purgePolicyRow(w)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(503, "Recording removal settings are unavailable.")
		}
		if policyRevision(row) != expected {
			return api.Fail(409, "Permanent removal settings changed. Review the current state again.")
		}
		if err := c.checkPurgePolicyAction(w, row, action, false); err != nil {
			return err
		}
		if err := purgePendingReviews(w); err != nil {
			return err
		}
		at := w.Now()
		key, dwell, expires = newID(), float64(days*purgeDay), at+recordingCleanupReviewMs
		if action == "disable" {
			dwell = row["dwell_ms"].JS()
		}
		evidence := jsjson.NewObject()
		evidence.Set("key", key)
		evidence.Set("actor", w.Profile.ID)
		evidence.Set("account", w.Profile.AccountID)
		evidence.Set("action", action)
		evidence.Set("expectedRevision", expected)
		if hasDays {
			evidence.Set("dwellDays", days)
		}
		evidence.Set("dwell", dwell)
		evidence.Set("at", at)
		digest, err = cleanupDigest(evidence)
		if err != nil {
			return err
		}
		_, err = w.Exec("INSERT INTO recording_purge_policy_previews VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL)", key, w.Profile.ID, w.Profile.AccountID, action, expected, dwell, digest, at, expires)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	explanation := purgeEnable
	if action == "disable" {
		explanation = purgeDisable
	}
	preview := purgePolicyPreview{key, action, expected, api.MathRound(api.Number(dwell) / purgeDay), digest, expires, explanation}
	return purgeResponse(201, preview, nil)
}

func (c *recordingCleanup) confirmPurgePolicy(r *api.Request, id, digest string) (api.Response, error) {
	if err := c.settlePurgePolicy(r); err != nil {
		return api.Response{}, err
	}
	var reply purgePolicyReceipt
	err := r.Write(func(w *api.Writing) error {
		if err := recordingAdmin(&w.Scope); err != nil {
			return err
		}
		row, err := purgePolicyRow(w)
		if err != nil {
			return err
		}
		preview, err := orphanOptionalRow(w, "recording_purge_policy_previews", "SELECT * FROM recording_purge_policy_previews WHERE id=? AND profile_id=? AND account_id=?", id, w.Profile.ID, w.Profile.AccountID)
		if err != nil {
			return err
		}
		if row == nil || preview == nil {
			return api.Fail(404, "This settings review is unavailable.")
		}
		if preview["digest"].JS() != digest {
			return api.Fail(409, "This settings review changed. Review again.")
		}
		reply.Action = scanText(preview, "action")
		if preview["confirmed_at"].JS() != nil {
			reply.Replayed = true
			reply.AppliedRevision = int64(api.Number(preview["applied_revision"].JS()))
			return nil
		}
		at := w.Now()
		if api.Number(preview["expires_at"].JS()) <= float64(at) {
			return api.Fail(409, "This settings review expired. Review again.")
		}
		if policyRevision(row) != policyRevision(preview) {
			return api.Fail(409, "Permanent removal settings changed after this review. Review again.")
		}
		if err := c.checkPurgePolicyAction(w, row, reply.Action, true); err != nil {
			return err
		}
		state := "off"
		if reply.Action == "enable" {
			state = "active"
		}
		revision, dwell := policyRevision(row)+1, preview["dwell_ms"].JS()
		if reply.Action == "enable" {
			if err := checkStoredPurgeDwell(preview); err != nil {
				return err
			}
		}
		if _, err := w.Exec("UPDATE recording_purge_policy SET state=?,revision=?,dwell_ms=?,profile_id=?,account_id=?,reason=?,updated_at=? WHERE id='recordings'", state, revision, dwell, w.Profile.ID, w.Profile.AccountID, reply.Action, at); err != nil {
			return err
		}
		if _, err := w.Exec("INSERT INTO recording_purge_policy_events VALUES (?,?,?,?,?,?,?,?,?)", newID(), revision, reply.Action, w.Profile.ID, w.Profile.AccountID, state, dwell, reply.Action, at); err != nil {
			return err
		}
		reply.AppliedRevision = revision
		_, err = w.Exec("UPDATE recording_purge_policy_previews SET confirmed_at=?,applied_revision=? WHERE id=?", at, revision, id)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	err = r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		row, err := purgePolicyRow(s)
		reply.Policy = purgePolicyDTO(row)
		reply.Superseded = reply.Policy.Revision != reply.AppliedRevision
		return err
	})
	return purgeResponse(200, reply, err)
}

func purgeResponse(status int, body any, err error) (api.Response, error) {
	if err != nil {
		return api.Response{}, err
	}
	if status != 200 && status != 201 {
		return api.Response{}, fmt.Errorf("invalid removal response status %d", status)
	}
	out := api.JSON(body)
	out.Status = status
	out.CacheControl = "private, no-store"
	return out, nil
}
