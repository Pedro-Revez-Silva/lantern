package routes

import (
	"context"
	"net/http"
	"strings"
	"sync"
	"time"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
	"lantern/internal/nodepath"
	"lantern/internal/store"
)

const (
	libraryLifecyclePath     = "manage/media-lifecycle"
	libraryLifecycleRefusal  = "Library recovery actions require an unrestricted native server administrator."
	libraryLifecycleFields   = "Check the library recovery fields."
	libraryPolicyFields      = "Check the library recovery settings fields."
	libraryPolicyEnable      = "Turning on library recovery actions lets an unrestricted native administrator move exactly reviewed library files into private recovery storage. Older or untracked players on this server are stopped and then refused, so update every app first. Moved files are unavailable to everyone until a separate recovery returns them to their exact original locations. Nothing is permanently deleted, and viewing history, catalogue identities and permanent keeps are preserved. These controls are available on the web only."
	libraryPolicyDisable     = "Turning off library recovery actions stops new moves. Recovery and reconciliation of files already retained stay available. Older players remain refused by this server until it restarts."
	libraryPolicyReviewLimit = 20
	libraryReviewMS          = 600000
)

type libraryCleanup struct {
	viewers           *viewerRegistry
	vod               *vodOwnership
	media             media.Options
	helper            string
	editsRoot         string
	optionHash        string
	effects           *mediaproc.Runner
	mu                sync.Mutex
	drained           chan struct{}
	libraries         map[string]bool
	operations        map[string]bool
	confirmations     map[string]*quarantineConfirmation
	retentionObserved libraryRetentionPause
	retentionWake     chan struct{}
}

func (c *libraryCleanup) policyRoute() api.Route {
	return api.Route{
		Group: LibraryCleanupGroup, Method: "*", Path: libraryLifecyclePath + "/*",
		NotReady: "library cleanup awaits review", StartupOnly: true,
		Tables: []store.Table{
			{Name: "media_lifecycle_policy", Columns: []string{"state", "revision", "profile_id", "account_id", "reason", "updated_at"}},
			{Name: "media_lifecycle_policy_events", Columns: []string{"id", "revision", "state"}},
			{Name: "media_lifecycle_policy_previews", Columns: []string{"id", "action", "revision", "expires_at", "confirmed_at"}},
			{Name: "media_quarantine_previews", Columns: []string{"id", "snapshot", "confirmed_at", "operation_id"}},
			{Name: "media_quarantine_operations", Columns: []string{"id", "state", "snapshot", "result", "claim_id"}},
			{Name: "media_quarantine_journals", Columns: []string{"library_id", "configuration", "sequence", "hash", "restore_token"}},
			{Name: "media_file_availability", Columns: []string{"file_id", "state", "operation_id"}},
			{Name: "media_purge_policy", Columns: []string{"id", "revision", "state", "dwell_ms"}},
			{Name: "media_purge_policy_previews", Columns: []string{"id", "digest", "confirmed_at"}},
			{Name: "media_purge_policy_events", Columns: []string{"id", "revision", "state"}},
			{Name: "media_purge_tombstones", Columns: []string{"operation_id", "slot", "file_id", "kind", "at"}},
		},
		Handle: c.lifecycleHTTP,
	}
}

func libraryLifecycleAdmin(s *api.Scope) error {
	return cleanupAdministrator(s, libraryLifecycleRefusal)
}

func (c *libraryCleanup) lifecycleHTTP(r *api.Request) (api.Response, error) {
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	method := r.HTTP.Method
	key, limit := "media-lifecycle:write:", 20
	if method == http.MethodGet {
		key, limit = "media-lifecycle:read:", 120
	}
	if err := r.RateLimit(key+r.Device, limit); err != nil {
		return api.Response{}, err
	}
	if err := r.Read(libraryLifecycleAdmin); err != nil {
		return api.Response{}, err
	}
	missing := api.Fail(404, "Unknown library recovery endpoint.")
	parts := strings.Split(strings.TrimPrefix(path, libraryLifecyclePath+"/"), "/")
	if method == http.MethodGet {
		switch {
		case len(parts) == 1 && parts[0] == "status":
			return c.quarantineStatus(r)
		case len(parts) == 1 && parts[0] == "operations":
			return c.quarantineOperations(r)
		case len(parts) == 1 && parts[0] == "candidates":
			return c.quarantineCandidates(r)
		case len(parts) == 2 && parts[0] == "operations" && fileeffects.ValidID(parts[1]):
			return c.quarantineOperationRead(r, parts[1])
		default:
			return api.Response{}, missing
		}
	}
	if method != http.MethodPost {
		return api.Response{}, missing
	}
	if r.SearchSize() != 0 {
		return api.Response{}, api.Fail(400, "Library recovery writes take no query parameters.")
	}
	if len(parts) != 1 && (len(parts) != 3 || !fileeffects.ValidID(parts[1]) || parts[2] != "confirm") {
		return api.Response{}, missing
	}
	switch parts[0] {
	case "policy-previews", "quarantine-previews", "recovery-previews", "reconciliation-previews", "purge-policy-previews", "purge-previews":
	default:
		return api.Response{}, missing
	}
	input, err := r.ReadStrictJSON(libraryLifecycleFields)
	if err != nil {
		return api.Response{}, err
	}
	if err := r.Read(libraryLifecycleAdmin); err != nil {
		return api.Response{}, err
	}
	action := "quarantine"
	switch parts[0] {
	case "recovery-previews":
		action = "recover"
	case "purge-previews":
		action = "purge"
	}
	if len(parts) == 1 {
		switch parts[0] {
		case "policy-previews":
			return c.previewPolicy(r, input)
		case "reconciliation-previews":
			return c.previewQuarantineReconcile(r, input)
		case "purge-policy-previews":
			return c.previewLibraryPurgePolicy(r, input)
		default:
			ids, note, err := quarantineInput(input, action)
			if err != nil {
				return api.Response{}, err
			}
			switch action {
			case "recover":
				return c.previewRecovery(r, ids[0], note)
			case "purge":
				return c.previewLibraryPurge(r, ids[0], note)
			default:
				return c.previewQuarantine(r, ids, note)
			}
		}
	}
	fields := quarantineReviewFields
	if parts[0] == "policy-previews" {
		fields = libraryPolicyFields
	}
	obj, ok := input.(*jsjson.Object)
	if !ok || obj.Len() != 2 || cleanupField(obj, "acknowledge") != true {
		return api.Response{}, api.Fail(400, fields)
	}
	digest, ok := cleanupField(obj, "digest").(string)
	if !ok || !fileeffects.ValidHash(digest) {
		return api.Response{}, api.Fail(400, fields)
	}
	switch parts[0] {
	case "policy-previews":
		return c.confirmPolicy(r, parts[1], digest)
	case "reconciliation-previews":
		return c.confirmQuarantineReconcile(r, parts[1], digest)
	case "purge-policy-previews":
		return c.confirmLibraryPurgePolicy(r, parts[1], digest)
	default:
		return c.confirmQuarantine(r, action, parts[1], digest)
	}
}

func libraryPolicyRow(q recordingQueries) (media.Row, error) {
	row, err := firstRow(q, "SELECT * FROM media_lifecycle_policy WHERE id='library'")
	if err == nil && row == nil {
		err = api.Fail(503, "Library recovery settings are unavailable.")
	}
	return row, err
}

func libraryPolicyEnabled(state string) bool {
	return state == "active" || state == "draining"
}

func libraryPolicyAllowed(action, state string) bool {
	if action == "enable" {
		return state == "off" || state == "paused"
	}
	return state != "off"
}

func writeLibraryPolicyEvent(w *api.Writing, revision int64, action, state string, actor, account, reason any) error {
	_, err := w.Exec("INSERT INTO media_lifecycle_policy_events VALUES (?,?,?,?,?,?,?,?)", newID(), revision, action, actor, account, state, reason, w.Now())
	return err
}

func pauseLibraryPolicy(ctx context.Context, k *api.Kernel) error {
	var revision int64
	var orphaned bool
	if err := k.BackgroundRead(ctx, func(b *api.Background) error {
		row, err := libraryPolicyRow(b)
		if err != nil || !libraryPolicyEnabled(policyState(row)) {
			return err
		}
		active, err := lifecycleEligible(b, scanText(row, "profile_id"), scanText(row, "account_id"))
		orphaned, revision = !active, policyRevision(row)
		return err
	}); err != nil || !orphaned {
		return err
	}
	return k.BackgroundWrite(ctx, func(b *api.Background) error {
		row, err := libraryPolicyRow(b)
		if err != nil || !libraryPolicyEnabled(policyState(row)) || policyRevision(row) != revision {
			return err
		}
		w := b.As(api.Profile{})
		if _, err := w.Exec("UPDATE media_lifecycle_policy SET state='paused',revision=?,reason='administrator-changed',updated_at=? WHERE id='library'", revision+1, w.Now()); err != nil {
			return err
		}
		return writeLibraryPolicyEvent(w, revision+1, "paused", "paused", nil, nil, "administrator-changed")
	})
}

func (c *libraryCleanup) beginCutover(k *api.Kernel, revision int64) <-chan struct{} {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.drained != nil {
		return c.drained
	}
	c.drained = make(chan struct{})
	done := c.drained
	c.vod.mu.Lock()
	c.vod.strict = true
	c.vod.mu.Unlock()
	recordings := c.viewers.beginStrict()
	k.Go(func(ctx context.Context) {
		c.vod.requireSourceOwnership(ctx)
		for _, player := range recordings {
			select {
			case <-player:
			case <-ctx.Done():
				return
			}
		}
		if ctx.Err() == nil {
			close(done)
			_ = promoteLibraryPolicy(ctx, k, revision)
		}
	})
	return done
}

func (c *libraryCleanup) cutoverState() string {
	c.mu.Lock()
	drained := c.drained
	c.mu.Unlock()
	if drained == nil {
		return "none"
	}
	select {
	case <-drained:
		return "complete"
	default:
		return "draining"
	}
}

func promoteLibraryPolicy(ctx context.Context, k *api.Kernel, revision int64) error {
	return k.BackgroundWrite(ctx, func(b *api.Background) error {
		row, err := libraryPolicyRow(b)
		if err != nil || policyState(row) != "draining" || policyRevision(row) != revision {
			return err
		}
		active, err := lifecycleEligible(b, scanText(row, "profile_id"), scanText(row, "account_id"))
		if err != nil || !active {
			return err
		}
		w := b.As(api.Profile{})
		_, err = w.Exec("UPDATE media_lifecycle_policy SET state='active',updated_at=? WHERE id='library' AND state='draining' AND revision=?", w.Now(), revision)
		return err
	})
}

func (c *libraryCleanup) refreshPolicy(ctx context.Context, k *api.Kernel) error {
	if err := pauseLibraryPolicy(ctx, k); err != nil {
		return err
	}
	var row media.Row
	if err := k.BackgroundRead(ctx, func(b *api.Background) (err error) {
		row, err = libraryPolicyRow(b)
		return err
	}); err != nil || !libraryPolicyEnabled(policyState(row)) {
		return err
	}
	revision := policyRevision(row)
	ready := c.beginCutover(k, revision)
	select {
	case <-ready:
		if policyState(row) == "draining" {
			return promoteLibraryPolicy(ctx, k, revision)
		}
	default:
	}
	return nil
}

func (c *libraryCleanup) requireLifecycleActive(k *api.Kernel, q recordingQueries) error {
	row, err := libraryPolicyRow(q)
	if err != nil {
		return err
	}
	switch policyState(row) {
	case "draining":
		return api.Fail(409, "Library recovery actions are still stopping older players. Try again shortly.")
	case "active":
	default:
		return api.Fail(409, "Library recovery actions are off. Review turning them on first.")
	}
	eligible, err := lifecycleEligible(q, scanText(row, "profile_id"), scanText(row, "account_id"))
	if err != nil {
		return err
	}
	if !eligible {
		return api.Fail(409, "Library recovery actions are paused because their administrator changed.")
	}
	select {
	case <-c.beginCutover(k, policyRevision(row)):
		return nil
	default:
		return api.Fail(503, "This server is still stopping older players. Try again shortly.")
	}
}

func (s *Services) StartLibraryCleanup(ctx context.Context, k *api.Kernel) error {
	c := &s.libraryCleanup
	c.effects = mediaproc.New(mediaproc.Config{Slots: 1})
	k.OnClose(c.effects.Close)
	if err := c.refreshPolicy(ctx, k); err != nil || c.cutoverState() == "none" {
		return err
	}
	select {
	case <-c.drained:
		return c.refreshPolicy(ctx, k)
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (c *libraryCleanup) readPolicy(r *api.Request) (lifecyclePolicy, error) {
	if err := c.refreshPolicy(r.Context(), r.Kernel()); err != nil {
		return lifecyclePolicy{}, err
	}
	var policy lifecyclePolicy
	err := r.Read(func(s *api.Scope) error {
		if err := libraryLifecycleAdmin(s); err != nil {
			return err
		}
		row, err := libraryPolicyRow(s)
		if err != nil {
			return err
		}
		local := c.cutoverState()
		policy = lifecyclePolicy{policyState(row), policyRevision(row), row["updated_at"].JS(), row["reason"].JS(), local, local != "none"}
		return nil
	})
	return policy, err
}

func (c *libraryCleanup) previewPolicy(r *api.Request, input any) (api.Response, error) {
	obj, ok := input.(*jsjson.Object)
	if !ok || obj.Len() != 2 {
		return api.Response{}, api.Fail(400, libraryPolicyFields)
	}
	action, _ := cleanupField(obj, "action").(string)
	expected, ok := cleanupRevision(cleanupField(obj, "expectedRevision"))
	if !ok || (action != "enable" && action != "disable") {
		return api.Response{}, api.Fail(400, libraryPolicyFields)
	}
	if err := pauseLibraryPolicy(r.Context(), r.Kernel()); err != nil {
		return api.Response{}, err
	}
	var key, digest string
	var expires int64
	err := r.Write(func(w *api.Writing) error {
		if err := libraryLifecycleAdmin(&w.Scope); err != nil {
			return err
		}
		row, err := libraryPolicyRow(w)
		if err != nil {
			return err
		}
		revision := policyRevision(row)
		if revision != expected {
			return api.Fail(409, "Library recovery settings changed. Review the current state again.")
		}
		if !libraryPolicyAllowed(action, policyState(row)) {
			if action == "enable" {
				return api.Fail(409, "Library recovery actions are already on.")
			}
			return api.Fail(409, "Library recovery actions are already off.")
		}
		now := w.Now()
		if _, err := w.Exec("DELETE FROM media_lifecycle_policy_previews WHERE confirmed_at IS NULL AND expires_at<=?", now); err != nil {
			return err
		}
		var pending int
		if err := w.QueryRow("SELECT COUNT(*) FROM media_lifecycle_policy_previews WHERE profile_id=? AND confirmed_at IS NULL", w.Profile.ID).Scan(&pending); err != nil {
			return err
		}
		if pending >= libraryPolicyReviewLimit {
			return api.Fail(429, "Finish or wait for an existing settings review before creating another.")
		}
		key, expires = newID(), now+libraryReviewMS
		proof := jsjson.NewObject()
		proof.Set("key", key)
		proof.Set("actor", w.Profile.ID)
		proof.Set("account", w.Profile.AccountID)
		proof.Set("action", action)
		proof.Set("expectedRevision", expected)
		proof.Set("at", now)
		digest, err = cleanupDigest(proof)
		if err != nil {
			return err
		}
		_, err = w.Exec("INSERT INTO media_lifecycle_policy_previews VALUES (?,?,?,?,?,?,?,?,NULL,NULL)",
			key, w.Profile.ID, w.Profile.AccountID, action, revision, digest, now, expires)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	explanation := libraryPolicyDisable
	if action == "enable" {
		explanation = libraryPolicyEnable
	}
	preview := lifecyclePolicyPreview{key, action, expected, digest, expires, explanation}
	return purgeResponse(201, preview, nil)
}

func (c *libraryCleanup) confirmPolicy(r *api.Request, id, digest string) (api.Response, error) {
	var action string
	var revision int64
	var replay bool
	err := r.Write(func(w *api.Writing) error {
		if err := libraryLifecycleAdmin(&w.Scope); err != nil {
			return err
		}
		preview, err := firstRow(w, "SELECT * FROM media_lifecycle_policy_previews WHERE id=? AND profile_id=? AND account_id=?", id, w.Profile.ID, w.Profile.AccountID)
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
		if !preview["confirmed_at"].IsNull() {
			revision, replay = int64(api.Number(preview["applied_revision"].JS())), true
			return nil
		}
		if api.Number(preview["expires_at"].JS()) <= float64(w.Now()) {
			return api.Fail(409, "This settings review expired. Review again.")
		}
		row, err := libraryPolicyRow(w)
		if err != nil {
			return err
		}
		if policyRevision(row) != policyRevision(preview) || !libraryPolicyAllowed(action, policyState(row)) {
			return api.Fail(409, "Library recovery settings changed after this review. Review again.")
		}
		revision = policyRevision(row) + 1
		state := "off"
		if action == "enable" {
			state = "draining"
		}
		_, err = w.Exec("UPDATE media_lifecycle_policy SET state=?,revision=?,profile_id=?,account_id=?,reason=?,updated_at=? WHERE id='library'",
			state, revision, w.Profile.ID, w.Profile.AccountID, action, w.Now())
		if err != nil {
			return err
		}
		if err := writeLibraryPolicyEvent(w, revision, action, state, w.Profile.ID, w.Profile.AccountID, action); err != nil {
			return err
		}
		_, err = w.Exec("UPDATE media_lifecycle_policy_previews SET confirmed_at=?,applied_revision=? WHERE id=?", w.Now(), revision, id)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if action == "enable" && !replay {
		drained := c.beginCutover(r.Kernel(), revision)
		wait := time.NewTimer(2 * time.Second)
		defer wait.Stop()
		select {
		case <-drained:
		case <-wait.C:
		case <-r.Context().Done():
		}
	}
	policy, err := c.readPolicy(r)
	return purgeResponse(200, struct {
		Action          string          `json:"action"`
		AppliedRevision int64           `json:"appliedRevision"`
		Replayed        bool            `json:"replayed"`
		Superseded      bool            `json:"superseded"`
		Policy          lifecyclePolicy `json:"policy"`
	}{action, revision, replay, policy.Revision != revision, policy}, err)
}
