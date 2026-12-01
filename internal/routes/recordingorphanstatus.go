package routes

import (
	"context"
	"net/http"
	"slices"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/media"
	"lantern/internal/recordingcleanup"
)

const orphanEnableExplanation = "Turning on orphan staging lets an unrestricted native administrator review moving exact unreferenced recording media (at least 24 hours old, owned by no recording or worker) into private archive storage. Each move is its own review and can be returned. Nothing is deleted, nothing runs automatically, and recording hide, permanent removal and other automation stay as they are. Stop every older Lantern server process using this archive first: older versions do not understand this storage."
const orphanDisableExplanation = "Turning off orphan staging stops new staging reviews. Staged media stays in private storage and can still be returned through a reviewed recovery."

type orphanPolicyView struct {
	State     string `json:"state"`
	Revision  int64  `json:"revision"`
	ChangedAt any    `json:"changedAt"`
	Reason    any    `json:"reason"`
}

type orphanReconciliation struct {
	Required bool     `json:"required"`
	Reasons  []string `json:"reasons"`
}

type orphanStatusView struct {
	Policy             orphanPolicyView     `json:"policy"`
	LifecycleActive    bool                 `json:"lifecycleActive"`
	Configured         bool                 `json:"configured"`
	Reasons            []string             `json:"reasons"`
	Reconcile          orphanReconciliation `json:"reconcile"`
	EnableExplanation  string               `json:"enableExplanation"`
	DisableExplanation string               `json:"disableExplanation"`
}

func orphanOptionalRow(q recordingQueries, table, body string, args ...any) (media.Row, error) {
	has, err := cleanupHas(q, table)
	if !has || err != nil {
		return nil, err
	}
	return firstRow(q, body, args...)
}

func orphanPolicyRow(q recordingQueries) (media.Row, error) {
	has, err := cleanupHas(q, "recording_orphan_policy")
	if !has || err != nil {
		return nil, err
	}
	version, err := firstRow(q, "SELECT value FROM settings WHERE key='recording_orphan_schema'")
	if err != nil {
		return nil, err
	}
	if version != nil && version["value"].JS() != "1" {
		return nil, api.Fail(503, recordingcleanup.ErrOrphanSchema.Error())
	}
	row, err := firstRow(q, "SELECT * FROM recording_orphan_policy WHERE id='recordings'")
	if err == nil && row == nil {
		err = api.Fail(503, "Orphan media settings are unavailable.")
	}
	return row, err
}

func (c *recordingCleanup) orphanPolicyLoss(q recordingQueries, row media.Row) (string, error) {
	c.mu.Lock()
	remembered := c.orphanPause
	c.mu.Unlock()
	if remembered.Revision == policyRevision(row) && remembered.Reason != "" {
		return remembered.Reason, nil
	}
	allowed, err := lifecycleEligible(q, scanText(row, "profile_id"), scanText(row, "account_id"))
	if err != nil {
		return "", err
	}
	if !allowed {
		return "administrator-changed", nil
	}
	storage, err := c.archiveFingerprint(q)
	if err != nil {
		return "", err
	}
	if c.root == "" || storage != scanText(row, "storage") {
		return "storage-changed", nil
	}
	mediaPolicy, err := lifecyclePolicyRow(q)
	if err != nil {
		return "", err
	}
	if !slices.Contains([]string{"active", "draining"}, policyState(mediaPolicy)) {
		return "lifecycle-changed", nil
	}
	return "", nil
}

func (c *recordingCleanup) observeOrphanPolicy(q recordingQueries, row media.Row) (retentionPause, error) {
	if policyState(row) != "active" {
		return retentionPause{}, nil
	}
	reason, err := c.orphanPolicyLoss(q, row)
	observed := retentionPause{policyRevision(row), reason}
	if err == nil && reason != "" {
		c.mu.Lock()
		if c.orphanPause.Reason == "" || c.orphanPause.Revision <= observed.Revision {
			c.orphanPause = observed
		}
		c.mu.Unlock()
	}
	return observed, err
}

func (c *recordingCleanup) pauseOrphanPolicy(ctx context.Context, k *api.Kernel) error {
	var observed retentionPause
	if err := k.BackgroundRead(ctx, func(b *api.Background) error {
		row, err := orphanPolicyRow(b)
		if err != nil {
			return err
		}
		observed, err = c.observeOrphanPolicy(b, row)
		return err
	}); err != nil || observed.Reason == "" {
		return err
	}
	err := k.BackgroundWrite(ctx, func(b *api.Background) error {
		row, err := orphanPolicyRow(b)
		if err != nil || policyState(row) != "active" || policyRevision(row) != observed.Revision {
			return err
		}
		next, now := observed.Revision+1, b.Now()
		if _, err := b.Exec("UPDATE recording_orphan_policy SET state='paused',revision=?,reason=?,updated_at=? WHERE id='recordings'",
			next, observed.Reason, now); err != nil {
			return err
		}
		_, err = b.Exec("INSERT INTO recording_orphan_policy_events VALUES (?,?,'paused',NULL,NULL,'paused',?,?)",
			newID(), next, observed.Reason, now)
		return err
	})
	if err == nil {
		c.mu.Lock()
		if c.orphanPause == observed {
			c.orphanPause = retentionPause{}
		}
		c.mu.Unlock()
	}
	return err
}

func (c *recordingCleanup) orphanReconcileStatus(q recordingQueries) (orphanReconciliation, error) {
	out := orphanReconciliation{Reasons: []string{}}
	for _, check := range []struct{ reason, table, query string }{
		{"restored", "settings", "SELECT '' AS operation FROM settings WHERE key='recording_orphan_restored'"},
		{"interrupted", "recording_orphan_progress", "SELECT operation_id AS operation FROM recording_orphan_progress WHERE state IN ('running','interrupted') LIMIT 2"},
		{"unverified", "recording_orphan_progress", "SELECT operation_id AS operation FROM recording_orphan_progress WHERE verified=0 AND state NOT IN ('running','interrupted') LIMIT 2"},
		{"owners", "recording_orphan_claims", `SELECT k.operation FROM recording_orphan_claims k JOIN media_claims c
			ON c.id=k.claim_id AND c.owner=k.owner
			WHERE (CASE WHEN json_valid(k.plan) THEN json_extract(k.plan,'$.action') END) IS NOT 'purge' LIMIT 2`},
	} {
		present, err := cleanupHas(q, check.table)
		if err != nil {
			return out, err
		}
		if !present {
			continue
		}
		rows, err := scanRows(q, check.query)
		if err != nil {
			return out, err
		}
		for _, row := range rows {
			if !c.activePurge(scanText(row, "operation")) {
				out.Reasons = append(out.Reasons, check.reason)
				break
			}
		}
	}
	out.Required = len(out.Reasons) != 0
	return out, nil
}

func (c *recordingCleanup) orphanArchiveReasons(q recordingQueries, reconcile orphanReconciliation) ([]string, error) {
	reasons := []string{}
	row, err := firstRow(q, "SELECT value FROM settings WHERE key='recording_storage_id'")
	if err != nil {
		return nil, err
	}
	if c.root == "" || !fileeffects.ValidID(scanText(row, "value")) {
		reasons = append(reasons, "storage-unconfigured")
	}
	if reconcile.Required {
		reasons = append(reasons, "reconcile-required")
	}
	restored, err := cleanupExists(q, "SELECT 1 FROM settings WHERE key='recording_purge_restored'")
	if restored {
		reasons = append(reasons, "removal-reconcile-required")
	}
	return reasons, err
}

func (c *recordingCleanup) orphanStatus(r *api.Request) (api.Response, error) {
	if err := c.settleOrphanPolicy(r); err != nil {
		return api.Response{}, err
	}
	dto := orphanStatusView{Configured: c.root != "", Reasons: []string{},
		EnableExplanation: orphanEnableExplanation, DisableExplanation: orphanDisableExplanation}
	err := r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		row, err := orphanPolicyRow(s)
		if err != nil {
			return err
		}
		dto.Policy = showOrphanPolicy(row)
		switch dto.Policy.State {
		case "off":
			dto.Reasons = append(dto.Reasons, "policy-off")
		case "paused":
			dto.Reasons = append(dto.Reasons, "policy-paused")
		case "active":
			observed, err := c.observeOrphanPolicy(s, row)
			if err != nil {
				return err
			}
			if observed.Reason != "" {
				dto.Reasons = append(dto.Reasons, "policy-paused")
			}
		}
		mediaPolicy, err := lifecyclePolicyRow(s)
		if err != nil {
			return err
		}
		life := policyState(mediaPolicy)
		dto.LifecycleActive = life == "active" && c.cutoverState() == "complete"
		if life != "active" && life != "draining" {
			dto.Reasons = append(dto.Reasons, "lifecycle-off")
		} else if !dto.LifecycleActive {
			dto.Reasons = append(dto.Reasons, "server-draining")
		}
		dto.Reconcile, err = c.orphanReconcileStatus(s)
		if err != nil {
			return err
		}
		reasons, err := c.orphanArchiveReasons(s, dto.Reconcile)
		dto.Reasons = append(dto.Reasons, reasons...)
		return err
	})
	return api.JSON(dto), err
}

func (c *recordingCleanup) orphanRoute(method, path string, handle func(*api.Request) (api.Response, error)) api.Route {
	return api.Route{Group: RecordingCleanupGroup, Method: method, Path: path,
		NotReady: "recording cleanup awaits review", StartupOnly: true, Handle: func(r *api.Request) (api.Response, error) {
			bucket, limit := "write:", 20
			if r.HTTP.Method == http.MethodGet {
				bucket, limit = "read:", 120
			}
			if err := r.RateLimit("recording-orphans:"+bucket+r.Device, limit); err != nil {
				return api.Response{}, err
			}
			defer func() { _ = c.pauseOrphanPolicy(r.Context(), r.Kernel()) }()
			if err := r.Read(recordingAdmin); err != nil {
				return api.Response{}, err
			}
			if path != orphanCandidatesPath && len(r.QueryPairs()) != 0 {
				return api.Response{}, api.Fail(400, "Orphan media requests take no query parameters.")
			}
			response, err := handle(r)
			response.CacheControl = "private, no-store"
			return response, err
		}}
}
