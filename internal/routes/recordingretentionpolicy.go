package routes

import (
	"context"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

const retentionDisableText = "Turning recording retention off stops new proposals and automatic hiding. Hidden recordings stay hidden and can be recovered with a separate review. Existing proposals can no longer be reviewed."
const retentionExplanation = "Recording retention is off unless an unrestricted native administrator confirms a policy. It only proposes recordings, or hides completed ones when that is explicitly acknowledged. Hiding is metadata only: media stays on disk, history and saved positions are kept, and recovery is a separate review. Retention never deletes or permanently removes media."

var retentionOwnerID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

type retentionPause struct {
	Revision int64
	Reason   string
}

func (c *recordingCleanup) retentionDependency(q recordingQueries, policy recordingRetentionPolicy) (string, error) {
	c.mu.Lock()
	observation := c.retentionPause
	c.mu.Unlock()
	if observation.Revision == policy.Revision && observation.Reason != "" {
		return observation.Reason, nil
	}
	ok, err := lifecycleEligible(q, scanText(policy.Row, "profile_id"), scanText(policy.Row, "account_id"))
	if err != nil {
		return "", err
	}
	if !ok {
		return "administrator-changed", nil
	}
	ownerKey, active, err := retentionOwnerFacts(q, policy.Owners)
	if err != nil {
		return "", err
	}
	if !active || ownerKey != scanText(policy.Row, "owner_fingerprint") {
		return "owners-changed", nil
	}
	life, err := lifecyclePolicyRow(q)
	if err != nil {
		return "", err
	}
	if (policyState(life) != "active" && policyState(life) != "draining") || policyRevision(life) != int64(api.Number(policy.Row["hide_revision"].JS())) {
		return "hide-policy-changed", nil
	}
	storage, err := c.archiveFingerprint(q)
	if err != nil {
		return "", err
	}
	if storage != scanText(policy.Row, "storage") {
		return "storage-changed", nil
	}
	return "", nil
}

func writeRetentionPolicyEvent(w *api.Writing, revision int64, action, state string, profile, account any, row media.Row, reason string) error {
	_, err := w.Exec("INSERT INTO recording_retention_policy_events VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", newID(), revision, action,
		state, profile, account, row["basis"].JS(), row["days"].JS(), row["mode"].JS(), row["owners"].JS(), reason, w.Now())
	return err
}

func (c *recordingCleanup) rememberRetentionPause(revision int64, reason string) {
	c.mu.Lock()
	c.retentionPause = retentionPause{revision, reason}
	c.mu.Unlock()
}

func (c *recordingCleanup) pauseRetention(ctx context.Context, k *api.Kernel) error {
	var observed retentionPause
	if err := k.BackgroundRead(ctx, func(b *api.Background) error {
		policy, err := retentionStoredPolicy(b)
		if err != nil || policy.State != "active" {
			return err
		}
		reason, err := c.retentionDependency(b, policy)
		observed = retentionPause{policy.Revision, reason}
		return err
	}); err != nil || observed.Reason == "" {
		return err
	}
	c.rememberRetentionPause(observed.Revision, observed.Reason)
	err := k.BackgroundWrite(ctx, func(b *api.Background) error {
		current, err := retentionStoredPolicy(b)
		if err != nil || current.State != "active" || current.Revision != observed.Revision {
			return err
		}
		w := b.As(api.Profile{})
		if _, err := w.Exec("UPDATE recording_retention_policy SET state='paused',revision=?,reason=?,updated_at=? WHERE id='recordings'",
			current.Revision+1, observed.Reason, w.Now()); err != nil {
			return err
		}
		return writeRetentionPolicyEvent(w, current.Revision+1, "paused", "paused", nil, nil, current.Row, observed.Reason)
	})
	if err == nil {
		c.mu.Lock()
		if c.retentionPause == observed {
			c.retentionPause = retentionPause{}
		}
		c.mu.Unlock()
	}
	return err
}

func (c *recordingCleanup) retentionPrerequisites(q recordingQueries) ([]string, error) {
	reasons := []string{}
	if c.root == "" {
		reasons = append(reasons, "storage-unconfigured")
	}
	life, err := lifecyclePolicyRow(q)
	if err != nil {
		return nil, err
	}
	if policyState(life) != "active" {
		reasons = append(reasons, "hide-policy-off")
	} else if c.cutoverState() != "complete" {
		reasons = append(reasons, "cutover-incomplete")
	}
	reconcile, err := c.purgeReconcileStatus(q)
	if err != nil {
		return nil, err
	}
	if reconcile.Required {
		reasons = append(reasons, "reconcile-required")
	}
	return reasons, nil
}

func (c *recordingCleanup) requireRetentionPrerequisites(q recordingQueries) error {
	reasons, err := c.retentionPrerequisites(q)
	if err != nil || len(reasons) == 0 {
		return err
	}
	text := map[string]string{
		"storage-unconfigured": "recording storage is not configured",
		"hide-policy-off":      "reviewed recording media actions are not on",
		"cutover-incomplete":   "this server is still stopping older recording players",
		"reconcile-required":   "the recording archive needs reconciliation",
	}
	for i, reason := range reasons {
		reasons[i] = text[reason]
	}
	return api.Fail(409, "Recording retention cannot be turned on now: "+strings.Join(reasons, "; ")+". Nothing was changed.")
}

func (c *recordingCleanup) activeRetention(q recordingQueries, revision int64) (recordingRetentionPolicy, error) {
	policy, err := retentionStoredPolicy(q)
	if err != nil {
		return policy, err
	}
	if policy.State != "active" || policy.Revision != revision {
		return policy, api.Fail(409, "Recording retention changed or is off. Review the current state again. Nothing was changed.")
	}
	reason, err := c.retentionDependency(q, policy)
	if err != nil {
		return policy, err
	}
	if reason != "" {
		c.rememberRetentionPause(policy.Revision, reason)
		return policy, api.Fail(409, "Recording retention is paused because its administrator, owners, storage or media actions changed. Nothing was changed.")
	}
	prerequisites, err := c.retentionPrerequisites(q)
	if err == nil && len(prerequisites) > 0 {
		err = api.Fail(409, "Recording retention prerequisites are not met now. Nothing was changed.")
	}
	return policy, err
}

type retentionOwnerView struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	AccountName string `json:"accountName"`
}

func retentionOwnerDTO(id string, row media.Row) retentionOwnerView {
	if row == nil {
		return retentionOwnerView{id, "Unavailable profile", ""}
	}
	return retentionOwnerView{id, cleanupText(row["name"].JS()), cleanupText(row["account_name"].JS())}
}

func retentionOwnersDTO(q recordingQueries, ids []string) ([]retentionOwnerView, error) {
	owners := make([]retentionOwnerView, 0, len(ids))
	for _, id := range ids {
		row, err := retentionOwner(q, id)
		if err != nil {
			return nil, err
		}
		owners = append(owners, retentionOwnerDTO(id, row))
	}
	return owners, nil
}

func retentionPolicyDTO(q recordingQueries, policy recordingRetentionPolicy) (any, error) {
	owners, err := retentionOwnersDTO(q, policy.Owners)
	if err != nil {
		return nil, err
	}
	return struct {
		State    string               `json:"state"`
		Revision int64                `json:"revision"`
		Basis    any                  `json:"basis"`
		Days     any                  `json:"days"`
		Mode     any                  `json:"mode"`
		Owners   []retentionOwnerView `json:"owners"`
		Changed  any                  `json:"changedAt"`
		Reason   any                  `json:"reason"`
	}{policy.State, policy.Revision, policy.Row["basis"].JS(), policy.Row["days"].JS(), policy.Row["mode"].JS(),
		owners, policy.Row["updated_at"].JS(), policy.Row["reason"].JS()}, nil
}

type retentionPolicyInput struct {
	Action      string
	Revision    int64
	Basis, Mode string
	Days        int64
	Owners      []string
}

func parseRetentionPolicy(input any) (retentionPolicyInput, error) {
	var out retentionPolicyInput
	refuse := api.Fail(400, recordingRetentionFields)
	obj, ok := input.(*jsjson.Object)
	if !ok {
		return out, refuse
	}
	out.Action, _ = cleanupField(obj, "action").(string)
	out.Revision, ok = cleanupRevision(cleanupField(obj, "expectedRevision"))
	if !ok {
		return out, refuse
	}
	if out.Action == "disable" && obj.Len() == 2 {
		out.Owners = []string{}
		return out, nil
	}
	if out.Action != "configure" || obj.Len() != 6 {
		return out, refuse
	}
	out.Basis, _ = cleanupField(obj, "basis").(string)
	out.Mode, _ = cleanupField(obj, "mode").(string)
	out.Days, ok = cleanupRevision(cleanupField(obj, "days"))
	owners, list := cleanupField(obj, "owners").([]any)
	if !ok || !list || len(owners) < 1 || len(owners) > 32 || out.Days < 7 || out.Days > 3650 ||
		(out.Basis != "completion" && out.Basis != "age") || (out.Mode != "propose" && out.Mode != "hide") {
		return out, refuse
	}
	seen := map[string]bool{}
	for _, entry := range owners {
		id, ok := entry.(string)
		if !ok || !retentionOwnerID.MatchString(id) {
			return out, refuse
		}
		out.Owners = append(out.Owners, id)
	}
	if out.Basis == "age" && out.Mode != "propose" {
		return out, api.Fail(400, "The age basis only creates proposals; it can never hide automatically.")
	}
	for _, id := range out.Owners {
		if seen[id] {
			return out, api.Fail(400, "Choose each recording owner only once.")
		}
		seen[id] = true
	}
	slices.Sort(out.Owners)
	return out, nil
}

func retentionPolicyReviewView(q recordingQueries, row media.Row) (any, error) {
	ids, err := retentionOwnerIDs(row)
	if err != nil {
		return nil, err
	}
	owners, err := retentionOwnersDTO(q, ids)
	if err != nil {
		return nil, err
	}
	age, auto := scanText(row, "basis") == "age", scanText(row, "mode") == "hide"
	lines := []string{retentionDisableText}
	if scanText(row, "action") == "configure" {
		lines = retentionReviewLines(owners, int64(api.Number(row["days"].JS())), age, auto)
	}
	return struct {
		ID       any                  `json:"id"`
		Action   any                  `json:"action"`
		Revision any                  `json:"revision"`
		Digest   any                  `json:"digest"`
		Expires  any                  `json:"expiresAt"`
		Basis    any                  `json:"basis"`
		Days     any                  `json:"days"`
		Mode     any                  `json:"mode"`
		Owners   []retentionOwnerView `json:"owners"`
		Requires struct {
			Unwatched bool `json:"unwatched"`
			Auto      bool `json:"automaticHide"`
		} `json:"requires"`
		Lines []string `json:"lines"`
	}{row["id"].JS(), row["action"].JS(), row["base_revision"].JS(), row["digest"].JS(), row["expires_at"].JS(),
		row["basis"].JS(), row["days"].JS(), row["mode"].JS(), owners, struct {
			Unwatched bool `json:"unwatched"`
			Auto      bool `json:"automaticHide"`
		}{age, auto}, lines}, nil
}

func retentionReviewLines(owners []retentionOwnerView, days int64, age, auto bool) []string {
	basis := fmt.Sprintf("Basis: recordings their owner completed more than %d days ago. Missing, reset or another profile’s progress never counts as completion.", days)
	if age {
		basis = fmt.Sprintf("Basis: finished recordings that ended and last changed more than %d days ago. This includes UNWATCHED recordings.", days)
	}
	names := make([]string, 0, len(owners))
	for _, owner := range owners {
		names = append(names, owner.Name)
	}
	mode := "Mode: propose recordings only. Nothing is hidden until you review and confirm a proposal."
	if auto {
		mode = "Mode: automatically hide eligible recordings once a day, through the same reviewed metadata-only hide."
	}
	return []string{basis, fmt.Sprintf("Recording owners: %s (%d selected). Recordings of other profiles are never considered.", strings.Join(names, ", "), len(names)),
		mode, "Never eligible: kept recordings (directly, through trims or a native title or episode), captures, pending trims, recordings in use, recordings someone saved progress on in the last 24 hours, and anything Lantern cannot verify.",
		"Hiding keeps every file on disk and all history and saved positions. Recovery is a separate review on each recording. Retention never deletes or permanently removes media and never turns on any other setting."}
}

func retentionReviewLimit(w *api.Writing) error {
	at := w.Now()
	if _, err := w.Exec("DELETE FROM recording_retention_policy_previews WHERE confirmed_at IS NULL AND expires_at<=?", at-recordingRetentionDay); err != nil {
		return err
	}
	var count int64
	err := w.QueryRow(`SELECT (SELECT COUNT(*) FROM recording_retention_policy_previews WHERE profile_id=? AND confirmed_at IS NULL AND expires_at>?)
		+ (SELECT COUNT(*) FROM recording_retention_reviews WHERE kind='manual' AND profile_id=? AND confirmed_at IS NULL AND expires_at>?)`,
		w.Profile.ID, at, w.Profile.ID, at).Scan(&count)
	if err == nil && count >= 20 {
		return api.Fail(429, "Finish or wait for an existing retention review before creating another.")
	}
	return err
}

func retentionPolicyPreviewRow(s *api.Scope, id string) (media.Row, error) {
	row, err := firstRow(s, "SELECT * FROM recording_retention_policy_previews WHERE id=? AND profile_id=? AND account_id=?", id, s.Profile.ID, s.Profile.AccountID)
	if err == nil && row == nil {
		err = api.Fail(404, "This settings review is unavailable.")
	}
	return row, err
}

func (c *recordingCleanup) previewRetentionPolicy(r *api.Request, input any) (api.Response, error) {
	parsed, err := parseRetentionPolicy(input)
	if err != nil {
		return api.Response{}, err
	}
	if err := c.prepareLifecycle(r); err != nil {
		return api.Response{}, err
	}
	if err := c.pauseRetention(r.Context(), r.Kernel()); err != nil {
		return api.Response{}, err
	}
	if parsed.Action == "configure" {
		if err := r.Read(func(s *api.Scope) error { return c.requireRetentionPrerequisites(s) }); err != nil {
			return api.Response{}, err
		}
	}
	key := newID()
	err = r.Write(func(w *api.Writing) error {
		if err := retentionAdmin(&w.Scope); err != nil {
			return err
		}
		policy, err := retentionStoredPolicy(w)
		if err != nil {
			return err
		}
		if parsed.Revision != policy.Revision {
			return api.Fail(409, "Recording retention changed. Review the current state again.")
		}
		if parsed.Action == "disable" && policy.State == "off" {
			return api.Fail(409, "Recording retention is already off.")
		}
		var basis, days, mode, ownerKey, storage, hide any
		if parsed.Action == "configure" {
			if err := c.requireRetentionPrerequisites(w); err != nil {
				return err
			}
			fingerprint, active, err := retentionOwnerFacts(w, parsed.Owners)
			if err != nil {
				return err
			}
			if !active {
				return api.Fail(409, "A chosen recording owner is unavailable. Choose owners again.")
			}
			storage, err = c.archiveFingerprint(w)
			if err != nil {
				return err
			}
			life, err := lifecyclePolicyRow(w)
			if err != nil {
				return err
			}
			basis, days, mode, ownerKey, hide = parsed.Basis, parsed.Days, parsed.Mode, fingerprint, policyRevision(life)
		}
		if err := retentionReviewLimit(w); err != nil {
			return err
		}
		owners, err := jsjson.Marshal(parsed.Owners)
		if err != nil {
			return err
		}
		now := w.Now()
		digest, err := cleanupDigest(struct {
			Key              string `json:"key"`
			Actor            string `json:"actor"`
			Account          string `json:"account"`
			Action           string `json:"action"`
			Base             int64  `json:"base"`
			Basis            any    `json:"basis"`
			Days             any    `json:"days"`
			Mode             any    `json:"mode"`
			Owners           string `json:"owners"`
			OwnerFingerprint any    `json:"ownerFingerprint"`
			Storage          any    `json:"storage"`
			HideRevision     any    `json:"hideRevision"`
			At               int64  `json:"at"`
		}{key, w.Profile.ID, w.Profile.AccountID, parsed.Action, policy.Revision, basis, days, mode, string(owners), ownerKey, storage, hide, now})
		if err != nil {
			return err
		}
		_, err = w.Exec("INSERT INTO recording_retention_policy_previews VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)",
			key, w.Profile.ID, w.Profile.AccountID, parsed.Action, policy.Revision, basis, days, mode, string(owners), ownerKey, storage, hide,
			digest, now, now+recordingCleanupReviewMs)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	var response any
	err = r.Read(func(s *api.Scope) error {
		if err := retentionAdmin(s); err != nil {
			return err
		}
		row, err := retentionPolicyPreviewRow(s, key)
		if err != nil {
			return err
		}
		response, err = retentionPolicyReviewView(s, row)
		return err
	})
	return api.Response{Status: 201, Body: response}, err
}

type retentionConsent struct {
	Digest        string
	Unwatched     bool
	AutomaticHide bool
}

func parseRetentionConsent(input any) (retentionConsent, error) {
	out := retentionConsent{}
	obj, ok := input.(*jsjson.Object)
	refuse := api.Fail(400, recordingRetentionFields)
	if !ok || cleanupField(obj, "acknowledge") != true {
		return out, refuse
	}
	out.Digest, _ = cleanupField(obj, "digest").(string)
	if !fileeffects.ValidHash(out.Digest) {
		return out, refuse
	}
	allowed := 2
	for key, dst := range map[string]*bool{"unwatched": &out.Unwatched, "automaticHide": &out.AutomaticHide} {
		if value, known := obj.Get(key); known {
			if value != true {
				return out, refuse
			}
			*dst = true
			allowed++
		}
	}
	if allowed != obj.Len() {
		return out, refuse
	}
	return out, nil
}

func (c *recordingCleanup) confirmRetentionPolicy(r *api.Request, id string, input any) (api.Response, error) {
	consent, err := parseRetentionConsent(input)
	if err != nil {
		return api.Response{}, err
	}
	if err := c.prepareLifecycle(r); err != nil {
		return api.Response{}, err
	}
	if err := c.pauseRetention(r.Context(), r.Kernel()); err != nil {
		return api.Response{}, err
	}
	var action string
	var revision int64
	var replay bool
	if err := r.Write(func(w *api.Writing) error {
		if err := retentionAdmin(&w.Scope); err != nil {
			return err
		}
		preview, err := retentionPolicyPreviewRow(&w.Scope, id)
		if err != nil {
			return err
		}
		if scanText(preview, "digest") != consent.Digest {
			return api.Fail(409, "This settings review changed. Review the current state again.")
		}
		action = scanText(preview, "action")
		if preview["confirmed_at"].JS() != nil {
			revision, replay = int64(api.Number(preview["applied_revision"].JS())), true
			return nil
		}
		if api.Number(preview["expires_at"].JS()) <= float64(w.Now()) {
			return api.Fail(409, "This settings review expired. Review again.")
		}
		age, auto := scanText(preview, "basis") == "age", scanText(preview, "mode") == "hide"
		if age != consent.Unwatched || auto != consent.AutomaticHide {
			if age {
				return api.Fail(400, "Acknowledge that this policy includes unwatched recordings.")
			}
			if auto {
				return api.Fail(400, "Acknowledge automatic hiding before turning it on.")
			}
			return api.Fail(400, recordingRetentionFields)
		}
		policy, err := retentionStoredPolicy(w)
		if err != nil {
			return err
		}
		if policy.Revision != int64(api.Number(preview["base_revision"].JS())) || action == "disable" && policy.State == "off" {
			return api.Fail(409, "Recording retention changed after this review. Review again.")
		}
		revision = policy.Revision + 1
		now := w.Now()
		if action == "configure" {
			if err := c.applyRetentionPolicy(w, revision, preview); err != nil {
				return err
			}
		} else {
			if _, err := w.Exec("UPDATE recording_retention_policy SET state='off',revision=?,reason='disabled',updated_at=? WHERE id='recordings'", revision, now); err != nil {
				return err
			}
			if err := writeRetentionPolicyEvent(w, revision, "disabled", "off", w.Profile.ID, w.Profile.AccountID, policy.Row, "disabled"); err != nil {
				return err
			}
		}
		_, err = w.Exec("UPDATE recording_retention_policy_previews SET confirmed_at=?,applied_revision=? WHERE id=?", now, revision, id)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	if action == "configure" && !replay {
		c.wakeRetention()
	}
	var result any
	err = r.Read(func(s *api.Scope) error {
		if err := retentionAdmin(s); err != nil {
			return err
		}
		policy, err := retentionStoredPolicy(s)
		if err != nil {
			return err
		}
		view, err := retentionPolicyDTO(s, policy)
		result = struct {
			Action     string `json:"action"`
			Revision   int64  `json:"appliedRevision"`
			Replayed   bool   `json:"replayed"`
			Superseded bool   `json:"superseded"`
			Policy     any    `json:"policy"`
		}{action, revision, replay, policy.Revision != revision, view}
		return err
	})
	return api.JSON(result), err
}

func (c *recordingCleanup) applyRetentionPolicy(w *api.Writing, revision int64, preview media.Row) error {
	if err := c.requireRetentionPrerequisites(w); err != nil {
		return err
	}
	owners, err := retentionOwnerIDs(preview)
	if err != nil {
		return err
	}
	ownerKey, active, err := retentionOwnerFacts(w, owners)
	if err != nil {
		return err
	}
	storage, err := c.archiveFingerprint(w)
	if err != nil {
		return err
	}
	life, err := lifecyclePolicyRow(w)
	if err != nil {
		return err
	}
	if !active || ownerKey != scanText(preview, "owner_fingerprint") || storage != scanText(preview, "storage") ||
		policyRevision(life) != int64(api.Number(preview["hide_revision"].JS())) {
		return api.Fail(409, "Recording owners, storage or recording media actions changed. Review again.")
	}
	if _, err := w.Exec(`UPDATE recording_retention_policy SET state='active',revision=?,basis=?,days=?,mode=?,owners=?,
			owner_fingerprint=?,profile_id=?,account_id=?,storage=?,hide_revision=?,reason='configured',updated_at=? WHERE id='recordings'`,
		revision, preview["basis"].JS(), preview["days"].JS(), preview["mode"].JS(), preview["owners"].JS(),
		ownerKey, w.Profile.ID, w.Profile.AccountID, storage, policyRevision(life), w.Now()); err != nil {
		return err
	}
	if err := writeRetentionPolicyEvent(w, revision, "configured", "active", w.Profile.ID, w.Profile.AccountID, preview, "configured"); err != nil {
		return err
	}
	_, err = w.Exec("UPDATE recording_retention_worker SET policy_revision=?,cursor_owner=0,cursor_after='',next_pass_at=0 WHERE id='recordings'", revision)
	return err
}
