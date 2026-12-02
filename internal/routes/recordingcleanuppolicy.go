package routes

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
)

const lifecycleEnable = "Turning on recording media actions lets an unrestricted native administrator hide exactly reviewed, finished recordings. Older or untracked recording players on this server are stopped and then refused, so update every app first. Hidden media stays on disk and returns only through a separate reviewed recovery. Nothing is deleted, purged or retained automatically, and permanent keeps are respected."
const lifecycleDisable = "Turning off recording media actions stops new hides. Hidden recordings stay hidden and can still be recovered through a review. Older recording players remain refused by this server until it restarts."

type lifecyclePolicy struct {
	State           string `json:"state"`
	Revision        int64  `json:"revision"`
	ChangedAt       any    `json:"changedAt"`
	Reason          any    `json:"reason"`
	LocalCutover    string `json:"localCutover"`
	StrictAdmission bool   `json:"strictAdmission"`
}

type lifecyclePolicyStatus struct {
	Policy             lifecyclePolicy `json:"policy"`
	Configured         bool            `json:"configured"`
	EnableExplanation  string          `json:"enableExplanation"`
	DisableExplanation string          `json:"disableExplanation"`
}

func lifecyclePolicyRow(q recordingQueries) (media.Row, error) {
	return firstRow(q, "SELECT * FROM recording_lifecycle_policy WHERE id='recordings'")
}

func policyState(row media.Row) string {
	if row == nil {
		return "off"
	}
	return scanText(row, "state")
}

func policyRevision(row media.Row) int64 {
	return int64(api.Number(row["revision"].JS()))
}

func writeLifecycleEvent(w *api.Writing, revision int64, action, state string, actor, account, reason any) error {
	_, err := w.Exec("INSERT INTO recording_lifecycle_policy_events VALUES (?,?,?,?,?,?,?,?)", newID(), revision, action, actor, account, state, reason, w.Now())
	return err
}

func lifecycleEligible(q recordingQueries, profile, account string) (bool, error) {
	if profile == "" || account == "" || account == api.DemoHousehold {
		return false, nil
	}
	var row api.ProfileRow
	raw, err := q.Query("SELECT "+api.ProfileColumns+",a.is_admin FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=? AND a.id=? AND p.disabled=0 AND a.disabled=0", profile, account)
	if err != nil {
		return false, err
	}
	defer raw.Close()
	if !raw.Next() {
		return false, raw.Err()
	}
	var admin bool
	if err := raw.Scan(append(row.Targets(), &admin)...); err != nil {
		return false, err
	}
	p := row.DTO()
	return admin && p.IsManager && p.AgeLimit == nil, nil
}

func (c *recordingCleanup) invalidLifecyclePolicy(q recordingQueries, row media.Row) (bool, error) {
	if !slices.Contains([]string{"active", "draining"}, policyState(row)) {
		return false, nil
	}
	revision := policyRevision(row)
	c.mu.Lock()
	alreadyObserved := c.observed != 0 && c.observed == revision
	c.mu.Unlock()
	if alreadyObserved {
		return true, nil
	}
	eligible, err := lifecycleEligible(q, scanText(row, "profile_id"), scanText(row, "account_id"))
	if err != nil || eligible {
		return false, err
	}
	c.mu.Lock()
	c.observed = revision
	c.mu.Unlock()
	return true, nil
}

func (c *recordingCleanup) observeLifecyclePause(r *api.Request) {
	_ = c.pauseLifecycle(r.Context(), r.Kernel())
}

func (c *recordingCleanup) pauseLifecycle(ctx context.Context, k *api.Kernel) error {
	var revision int64
	if err := k.BackgroundRead(ctx, func(b *api.Background) error {
		row, err := lifecyclePolicyRow(b)
		if err != nil {
			return err
		}
		invalid, err := c.invalidLifecyclePolicy(b, row)
		if invalid {
			revision = policyRevision(row)
		}
		return err
	}); err != nil || revision == 0 {
		return err
	}
	err := k.BackgroundWrite(ctx, func(b *api.Background) error {
		row, err := lifecyclePolicyRow(b)
		if err != nil || policyRevision(row) != revision || !slices.Contains([]string{"active", "draining"}, policyState(row)) {
			return err
		}
		w := b.As(api.Profile{})
		if _, err := w.Exec("UPDATE recording_lifecycle_policy SET state='paused',revision=?,reason='administrator-changed',updated_at=? WHERE id='recordings'", revision+1, w.Now()); err != nil {
			return err
		}
		return writeLifecycleEvent(w, revision+1, "paused", "paused", nil, nil, "administrator-changed")
	})
	if err == nil {
		c.mu.Lock()
		if c.observed == revision {
			c.observed = 0
		}
		c.mu.Unlock()
	}
	return err
}

func (c *recordingCleanup) beginCutover(k *api.Kernel) <-chan struct{} {
	c.mu.Lock()
	if existing := c.cutover; existing != nil {
		c.mu.Unlock()
		return existing
	}
	ready := make(chan struct{})
	c.cutover = ready
	c.mu.Unlock()
	pending := c.viewers.beginStrict()
	if len(pending) == 0 {
		close(ready)
		return ready
	}
	k.Go(func(ctx context.Context) {
		for _, player := range pending {
			select {
			case <-player:
			case <-ctx.Done():
				return
			}
		}
		close(ready)
		_ = c.resumeLifecycle(ctx, k)
	})
	return ready
}

func (c *recordingCleanup) cutoverState() string {
	c.mu.Lock()
	ready := c.cutover
	c.mu.Unlock()
	if ready == nil {
		return "none"
	}
	select {
	case <-ready:
		return "complete"
	default:
		return "draining"
	}
}

func (c *recordingCleanup) resumeLifecycle(ctx context.Context, k *api.Kernel) error {
	var state string
	var revision int64
	if err := k.BackgroundRead(ctx, func(b *api.Background) error {
		row, err := lifecyclePolicyRow(b)
		if err != nil {
			return err
		}
		state, revision = policyState(row), policyRevision(row)
		return nil
	}); err != nil {
		return err
	}
	if state != "active" && state != "draining" {
		return nil
	}
	ready := c.beginCutover(k)
	if state != "draining" {
		return nil
	}
	select {
	case <-ready:
		return k.BackgroundWrite(ctx, func(b *api.Background) error {
			row, err := lifecyclePolicyRow(b)
			if err != nil || policyState(row) != "draining" || policyRevision(row) != revision {
				return err
			}
			invalid, err := c.invalidLifecyclePolicy(b, row)
			if err != nil || invalid {
				return err
			}
			_, err = b.Exec("UPDATE recording_lifecycle_policy SET state='active',updated_at=? WHERE id='recordings' AND state='draining' AND revision=?", b.Now(), revision)
			return err
		})
	default:
		return nil
	}
}

func (s *Services) StartRecordingCleanup(ctx context.Context, k *api.Kernel) error {
	s.cleanup.purgeRunner = mediaproc.New(mediaproc.Config{Slots: 1})
	k.OnClose(s.cleanup.purgeRunner.Close)
	k.OnClose(s.cleanup.browses.close)
	if err := s.cleanup.pauseLifecycle(ctx, k); err != nil {
		return err
	}
	if err := settleLifecycleClaims(ctx, k); err != nil {
		return err
	}
	return s.cleanup.resumeLifecycle(ctx, k)
}

func (c *recordingCleanup) prepareLifecycle(r *api.Request) error {
	if err := c.pauseLifecycle(r.Context(), r.Kernel()); err != nil {
		return err
	}
	if err := settleLifecycleClaims(r.Context(), r.Kernel()); err != nil {
		return err
	}
	return c.resumeLifecycle(r.Context(), r.Kernel())
}

func (c *recordingCleanup) readLifecyclePolicy(r *api.Request) (lifecyclePolicy, error) {
	var result lifecyclePolicy
	err := r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		row, err := lifecyclePolicyRow(s)
		if err != nil {
			return err
		}
		state := c.cutoverState()
		result = lifecyclePolicy{policyState(row), policyRevision(row), row["updated_at"].JS(), row["reason"].JS(), state, state != "none"}
		return nil
	})
	return result, err
}

func (c *recordingCleanup) lifecycleStatus(r *api.Request) (api.Response, error) {
	if err := c.prepareLifecycle(r); err != nil {
		return api.Response{}, err
	}
	policy, err := c.readLifecyclePolicy(r)
	return api.JSON(lifecyclePolicyStatus{policy, c.root != "", lifecycleEnable, lifecycleDisable}), err
}

func lifecyclePolicyAllowed(action, state string) bool {
	if action == "enable" {
		return state == "off" || state == "paused"
	}
	return action == "disable" && state != "off"
}

type lifecyclePolicyPreview struct {
	ID          string `json:"id"`
	Action      string `json:"action"`
	Revision    int64  `json:"revision"`
	Digest      string `json:"digest"`
	ExpiresAt   int64  `json:"expiresAt"`
	Explanation string `json:"explanation"`
}

func lifecycleReviewLimit(w *api.Writing) error {
	now := w.Now()
	for _, table := range []string{"recording_lifecycle_policy_previews", "recording_lifecycle_reviews"} {
		if _, err := w.Exec("DELETE FROM "+table+" WHERE confirmed_at IS NULL AND expires_at<=?", now); err != nil {
			return err
		}
	}
	var count int
	err := w.QueryRow(`SELECT (SELECT COUNT(*) FROM recording_lifecycle_policy_previews WHERE profile_id=? AND confirmed_at IS NULL)
		+ (SELECT COUNT(*) FROM recording_lifecycle_reviews WHERE profile_id=? AND confirmed_at IS NULL)`, w.Profile.ID, w.Profile.ID).Scan(&count)
	if err == nil && count >= 20 {
		return api.Fail(429, "Finish or wait for an existing recording review before creating another.")
	}
	return err
}

func (c *recordingCleanup) previewLifecyclePolicy(r *api.Request, input any) (api.Response, error) {
	obj, ok := input.(*jsjson.Object)
	if !ok || obj.Len() != 2 {
		return api.Response{}, api.Fail(400, recordingCleanupFields)
	}
	action, _ := cleanupField(obj, "action").(string)
	revision, ok := cleanupRevision(cleanupField(obj, "expectedRevision"))
	if !ok || (action != "enable" && action != "disable") {
		return api.Response{}, api.Fail(400, recordingCleanupFields)
	}
	if err := c.prepareLifecycle(r); err != nil {
		return api.Response{}, err
	}
	var key, digest string
	var expires int64
	err := r.Write(func(w *api.Writing) error {
		if err := recordingAdmin(&w.Scope); err != nil {
			return err
		}
		row, err := lifecyclePolicyRow(w)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(503, "Recording media settings are unavailable.")
		}
		if policyRevision(row) != revision {
			return api.Fail(409, "Recording media settings changed. Review the current state again.")
		}
		if !lifecyclePolicyAllowed(action, policyState(row)) {
			if action == "enable" {
				return api.Fail(409, "Recording media actions are already on.")
			}
			return api.Fail(409, "Recording media actions are already off.")
		}
		if err := lifecycleReviewLimit(w); err != nil {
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
			At       int64  `json:"at"`
		}{key, w.Profile.ID, w.Profile.AccountID, action, revision, now})
		if err != nil {
			return err
		}
		_, err = w.Exec("INSERT INTO recording_lifecycle_policy_previews VALUES (?,?,?,?,?,?,?,?,NULL,NULL)", key, w.Profile.ID, w.Profile.AccountID, action, revision, digest, now, expires)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	explanation := lifecycleDisable
	if action == "enable" {
		explanation = lifecycleEnable
	}
	preview := lifecyclePolicyPreview{key, action, revision, digest, expires, explanation}
	return purgeResponse(201, preview, nil)
}

func (c *recordingCleanup) confirmLifecyclePolicy(r *api.Request, id, digest string) (api.Response, error) {
	var action string
	var revision int64
	var replay bool
	err := r.Write(func(w *api.Writing) error {
		if err := recordingAdmin(&w.Scope); err != nil {
			return err
		}
		preview, err := firstRow(w, "SELECT * FROM recording_lifecycle_policy_previews WHERE id=? AND profile_id=? AND account_id=?", id, w.Profile.ID, w.Profile.AccountID)
		if err != nil {
			return err
		}
		if preview == nil {
			return api.Fail(404, "This settings review is unavailable.")
		}
		if scanText(preview, "digest") != digest {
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
		row, err := lifecyclePolicyRow(w)
		if err != nil {
			return err
		}
		if policyRevision(row) != policyRevision(preview) || !lifecyclePolicyAllowed(action, policyState(row)) {
			return api.Fail(409, "Recording media settings changed after this review. Review again.")
		}
		revision = policyRevision(row) + 1
		state := "off"
		if action == "enable" {
			state = "draining"
		}
		if _, err := w.Exec("UPDATE recording_lifecycle_policy SET state=?,revision=?,profile_id=?,account_id=?,reason=?,updated_at=? WHERE id='recordings'",
			state, revision, w.Profile.ID, w.Profile.AccountID, action, w.Now()); err != nil {
			return err
		}
		if err := writeLifecycleEvent(w, revision, action, state, w.Profile.ID, w.Profile.AccountID, action); err != nil {
			return err
		}
		_, err = w.Exec("UPDATE recording_lifecycle_policy_previews SET confirmed_at=?,applied_revision=? WHERE id=?", w.Now(), revision, id)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if action == "enable" && !replay {
		ready := c.beginCutover(r.Kernel())
		wait := time.NewTimer(2 * time.Second)
		defer wait.Stop()
		select {
		case <-ready:
		case <-wait.C:
		case <-r.Context().Done():
		}
	}
	if err := c.prepareLifecycle(r); err != nil {
		return api.Response{}, err
	}
	policy, err := c.readLifecyclePolicy(r)
	return api.JSON(struct {
		ReviewID        string          `json:"reviewId"`
		Digest          string          `json:"digest"`
		Action          string          `json:"action"`
		AppliedRevision int64           `json:"appliedRevision"`
		Replayed        bool            `json:"replayed"`
		Superseded      bool            `json:"superseded"`
		Policy          lifecyclePolicy `json:"policy"`
	}{id, digest, action, revision, replay, policy.Revision != revision, policy}), err
}

type metadataClaimResource struct {
	Ordinal int    `json:"ordinal"`
	Scope   string `json:"scope"`
	Target  string `json:"target_id"`
	Library string `json:"library_id"`
	Device  any    `json:"device"`
	Inode   any    `json:"inode"`
}

func lifecycleClaimResources(q recordingQueries, id any) (string, bool, error) {
	rows, err := q.Query("SELECT ordinal,scope,target_id,library_id,device,inode FROM media_claim_resources WHERE claim_id=? ORDER BY ordinal", id)
	if err != nil {
		return "", false, err
	}
	defer rows.Close()
	values := []metadataClaimResource{}
	for rows.Next() {
		var resource metadataClaimResource
		if err := rows.Scan(&resource.Ordinal, &resource.Scope, &resource.Target, &resource.Library, &resource.Device, &resource.Inode); err != nil {
			return "", false, err
		}
		if resource.Scope != "recording" || !viewerToken.MatchString(resource.Target) || resource.Library != api.ArchiveScopeID ||
			resource.Device != nil || resource.Inode != nil {
			return "", false, nil
		}
		values = append(values, resource)
	}
	if err := rows.Err(); err != nil {
		return "", false, err
	}
	serial, err := json.Marshal(values)
	return string(serial), len(values) >= 1 && len(values) <= 8, err
}

func expiredLifecycleClaims(q recordingQueries, now int64) ([]media.Row, error) {
	return scanRows(q, `SELECT k.* FROM recording_lifecycle_metadata_claims k JOIN media_claims c
		 ON c.id=k.claim_id AND c.owner=k.owner WHERE c.kind='lifecycle' AND c.lease_until<=? ORDER BY k.at LIMIT 64`, now)
}

func settleLifecycleClaims(ctx context.Context, kernel *api.Kernel) error {
	var pending []media.Row
	if err := kernel.BackgroundRead(ctx, func(b *api.Background) error {
		var err error
		pending, err = expiredLifecycleClaims(b, b.Now())
		return err
	}); err != nil || len(pending) == 0 {
		return err
	}
	return kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		for _, row := range pending {
			id, owner := row["claim_id"].JS(), row["owner"].JS()
			active, err := firstRow(b, "SELECT 1 FROM media_claims WHERE id=? AND owner=? AND kind='lifecycle' AND lease_until<=?", id, owner, b.Now())
			if err != nil {
				return err
			}
			if active == nil {
				continue
			}
			serial, valid, err := lifecycleClaimResources(b, id)
			if err != nil {
				return err
			}
			if valid && serial == scanText(row, "resources") {
				if _, err := b.Exec("DELETE FROM media_claims WHERE id=? AND owner=? AND kind='lifecycle' AND lease_until<=?", id, owner, b.Now()); err != nil {
					return err
				}
			}
		}
		return nil
	})
}

var errLifecycleReplay = errors.New("recording media review was applied")
