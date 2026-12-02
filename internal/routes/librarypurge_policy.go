package routes

import (
	"context"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

const (
	libraryPurgeOff         = "Permanent removal is off. Review turning it on first; nothing was removed."
	libraryPurgeEnable      = "Turning on reviewed permanent removal lets an unrestricted native administrator permanently delete files that have stayed in private recovery storage for at least the recovery window. Each removal needs its own review. Nothing is removed automatically, by watched status, by a missing keep, or when this setting changes. The recovery window is not evidence that nobody wants the files."
	libraryPurgeDisable     = "Turning off reviewed permanent removal stops new removals. Retained files stay in recovery storage and can still be recovered. Files already deleted stay deleted."
	libraryPurgeExplanation = "Permanently delete exactly these retained files, their linked names and their caption files from private recovery storage. This cannot be undone: deleted files cannot be recovered by Lantern, a restore or a reconciliation. Catalogue records, viewing history, versions, reviewed ranges and provenance are kept and marked as deleted, and every route refuses them. Space is freed only when nothing else, such as another copy or an open file, still uses the bytes."
	libraryPurgeDay         = 86400000
)

func libraryPurgeEligible(q recordingQueries, profile, account string) (bool, error) {
	if profile == "" || account == "" || account == api.DemoHousehold {
		return false, nil
	}
	return cleanupExists(q, `SELECT 1 FROM profiles p JOIN accounts a ON a.id=p.account_id
		WHERE p.id=? AND a.id=? AND p.disabled=0 AND a.disabled=0 AND p.is_manager<>0 AND a.is_admin<>0 AND a.age_limit IS NULL`, profile, account)
}

func libraryPurgePolicyDTO(row media.Row) quarantinePurgePolicy {
	return quarantinePurgePolicy{policyState(row), policyRevision(row), api.MathRound(api.Number(row["dwell_ms"].JS()) / libraryPurgeDay), row["updated_at"].JS(), row["reason"].JS()}
}

func writeLibraryPurgePolicyEvent(w *api.Writing, revision int64, dwell any, action, state string, profile, account any, reason string) error {
	_, err := w.Exec("INSERT INTO media_purge_policy_events VALUES (?,?,?,?,?,?,?,?,?)", newID(), revision, action, profile, account, state, dwell, reason, w.Now())
	return err
}

func pauseLibraryPurgePolicy(ctx context.Context, k *api.Kernel) error {
	var revision int64
	var orphaned bool
	err := k.BackgroundRead(ctx, func(b *api.Background) error {
		row, err := quarantinePurgePolicyRow(b)
		if err != nil || policyState(row) != "active" {
			return err
		}
		eligible, err := libraryPurgeEligible(b, scanText(row, "profile_id"), scanText(row, "account_id"))
		orphaned, revision = !eligible, policyRevision(row)
		return err
	})
	if err != nil || !orphaned {
		return err
	}
	return k.BackgroundWrite(ctx, func(b *api.Background) error {
		row, err := quarantinePurgePolicyRow(b)
		if err != nil || policyState(row) != "active" || policyRevision(row) != revision {
			return err
		}
		w := b.As(api.Profile{})
		if _, err := w.Exec("UPDATE media_purge_policy SET state='paused',revision=?,reason='administrator-changed',updated_at=? WHERE id='library'", revision+1, w.Now()); err != nil {
			return err
		}
		return writeLibraryPurgePolicyEvent(w, revision+1, row["dwell_ms"].JS(), "paused", "paused", nil, nil, "administrator-changed")
	})
}

func requireLibraryPurge(q recordingQueries, revision *int64) (media.Row, error) {
	row, err := quarantinePurgePolicyRow(q)
	if err != nil {
		return nil, err
	}
	if policyState(row) != "active" {
		return nil, api.Fail(409, libraryPurgeOff)
	}
	eligible, err := libraryPurgeEligible(q, scanText(row, "profile_id"), scanText(row, "account_id"))
	if err != nil {
		return nil, err
	}
	if !eligible {
		return nil, api.Fail(409, "Permanent removal is paused because the administrator who turned it on changed.")
	}
	if revision != nil && policyRevision(row) != *revision {
		return nil, api.Fail(409, "Permanent removal settings changed after this review. Review again.")
	}
	dwell, valid := cleanupRevision(api.Number(row["dwell_ms"].JS()))
	if !valid || dwell < libraryPurgeDay {
		return nil, api.Fail(503, "Permanent removal settings are invalid; nothing was removed.")
	}
	return row, nil
}

type libraryPurgePolicyInput struct {
	action   string
	revision int64
	days     *int64
}

func parseLibraryPurgePolicy(input any) (libraryPurgePolicyInput, error) {
	bad := api.Fail(400, quarantineReviewFields)
	object, ok := input.(*jsjson.Object)
	if !ok || (object.Len() != 2 && object.Len() != 3) {
		return libraryPurgePolicyInput{}, bad
	}
	action, _ := cleanupField(object, "action").(string)
	revision, ok := cleanupRevision(cleanupField(object, "expectedRevision"))
	if !ok || action != "enable" && action != "disable" {
		return libraryPurgePolicyInput{}, bad
	}
	value := libraryPurgePolicyInput{action: action, revision: revision}
	if object.Len() == 3 {
		days, ok := cleanupRevision(cleanupField(object, "dwellDays"))
		if !ok || days < 1 || days > 365 {
			return libraryPurgePolicyInput{}, bad
		}
		if action == "disable" {
			return libraryPurgePolicyInput{}, api.Fail(400, "Check the permanent removal settings fields.")
		}
		value.days = &days
	}
	return value, nil
}

func (c *libraryCleanup) previewLibraryPurgePolicy(r *api.Request, input any) (api.Response, error) {
	value, err := parseLibraryPurgePolicy(input)
	if err != nil {
		return api.Response{}, err
	}
	if err := pauseLibraryPurgePolicy(r.Context(), r.Kernel()); err != nil {
		return api.Response{}, err
	}
	if value.action == "enable" {
		if err := r.Read(func(s *api.Scope) error { return c.requireLifecycleActive(r.Kernel(), s) }); err != nil {
			return api.Response{}, err
		}
	}
	var key, digest string
	var dwell float64
	var expires int64
	err = r.Write(func(w *api.Writing) error {
		if err := libraryLifecycleAdmin(&w.Scope); err != nil {
			return err
		}
		row, err := quarantinePurgePolicyRow(w)
		if err != nil {
			return err
		}
		if policyRevision(row) != value.revision {
			return api.Fail(409, "Permanent removal settings changed. Review the current state again.")
		}
		if !libraryPolicyAllowed(value.action, policyState(row)) {
			if value.action == "enable" {
				return api.Fail(409, "Permanent removal is already on.")
			}
			return api.Fail(409, "Permanent removal is already off.")
		}
		now := w.Now()
		if _, err := w.Exec("DELETE FROM media_purge_policy_previews WHERE confirmed_at IS NULL AND expires_at<=?", now); err != nil {
			return err
		}
		var pending int
		if err := w.QueryRow("SELECT COUNT(*) FROM media_purge_policy_previews WHERE profile_id=? AND confirmed_at IS NULL", w.Profile.ID).Scan(&pending); err != nil {
			return err
		}
		if pending >= libraryPolicyReviewLimit {
			return api.Fail(429, "Finish or wait for an existing settings review before creating another.")
		}
		dwell = api.Number(row["dwell_ms"].JS())
		if value.action == "enable" {
			dwell = 7 * libraryPurgeDay
			if value.days != nil {
				dwell = float64(*value.days * libraryPurgeDay)
			}
		}
		key, expires = newID(), now+libraryReviewMS
		proof := jsjson.NewObject()
		proof.Set("key", key)
		proof.Set("actor", w.Profile.ID)
		proof.Set("account", w.Profile.AccountID)
		proof.Set("action", value.action)
		proof.Set("expectedRevision", value.revision)
		if value.days != nil {
			proof.Set("dwellDays", *value.days)
		}
		proof.Set("dwellMs", dwell)
		proof.Set("now", now)
		digest, err = cleanupDigest(proof)
		if err != nil {
			return err
		}
		if _, err := w.Exec("INSERT INTO media_purge_policy_previews VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL)",
			key, w.Profile.ID, w.Profile.AccountID, value.action, value.revision, dwell, digest, now, expires); err != nil {
			return err
		}
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	explanation := libraryPurgeDisable
	if value.action == "enable" {
		explanation = libraryPurgeEnable
	}
	reply := retentionObject("id", key, "action", value.action, "revision", value.revision, "dwellDays", api.MathRound(dwell/libraryPurgeDay),
		"digest", digest, "expiresAt", expires, "explanation", explanation)
	return purgeResponse(201, reply, nil)
}

func (c *libraryCleanup) confirmLibraryPurgePolicy(r *api.Request, id, digest string) (api.Response, error) {
	var action string
	var revision int64
	var replay bool
	err := r.Write(func(w *api.Writing) error {
		if err := libraryLifecycleAdmin(&w.Scope); err != nil {
			return err
		}
		review, err := firstRow(w, "SELECT * FROM media_purge_policy_previews WHERE id=? AND profile_id=? AND account_id=?", id, w.Profile.ID, w.Profile.AccountID)
		if err != nil {
			return err
		}
		if review == nil {
			return api.Fail(404, "This settings review is unavailable.")
		}
		if scanText(review, "digest") != digest {
			return api.Fail(409, "This settings review changed. Review the current state again.")
		}
		action = scanText(review, "action")
		if review["confirmed_at"].JS() != nil {
			revision, replay = retentionNumber(review, "applied_revision"), true
			return nil
		}
		if api.Number(review["expires_at"].JS()) <= float64(w.Now()) {
			return api.Fail(409, "This settings review expired. Review again.")
		}
		row, err := quarantinePurgePolicyRow(w)
		if err != nil {
			return err
		}
		if policyRevision(row) != policyRevision(review) || !libraryPolicyAllowed(action, policyState(row)) {
			return api.Fail(409, "Permanent removal settings changed after this review. Review again.")
		}
		state := "off"
		if action == "enable" {
			if err := c.requireLifecycleActive(r.Kernel(), w); err != nil {
				return err
			}
			state = "active"
		}
		revision = policyRevision(row) + 1
		dwell := review["dwell_ms"].JS()
		if _, err := w.Exec("UPDATE media_purge_policy SET state=?,revision=?,dwell_ms=?,profile_id=?,account_id=?,reason=?,updated_at=? WHERE id='library'",
			state, revision, dwell, w.Profile.ID, w.Profile.AccountID, action, w.Now()); err != nil {
			return err
		}
		if err := writeLibraryPurgePolicyEvent(w, revision, dwell, action, state, w.Profile.ID, w.Profile.AccountID, action); err != nil {
			return err
		}
		_, err = w.Exec("UPDATE media_purge_policy_previews SET confirmed_at=?,applied_revision=? WHERE id=?", w.Now(), revision, id)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if err := pauseLibraryPurgePolicy(r.Context(), r.Kernel()); err != nil {
		return api.Response{}, err
	}
	var result any
	err = r.Read(func(s *api.Scope) error {
		if err := libraryLifecycleAdmin(s); err != nil {
			return err
		}
		row, err := quarantinePurgePolicyRow(s)
		if err != nil {
			return err
		}
		result = retentionObject("action", action, "appliedRevision", revision, "replayed", replay,
			"superseded", policyRevision(row) != revision, "purge", libraryPurgePolicyDTO(row))
		return nil
	})
	return purgeResponse(200, result, err)
}
