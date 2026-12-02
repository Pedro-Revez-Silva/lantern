package routes

import (
	"net/http"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/nodepath"
)

const orphanPurgePath = "manage/recording-orphan-purge"
const orphanPurgeFields = "Check the orphan media removal fields."

func (c *recordingCleanup) orphanPurgeHTTP(r *api.Request) (api.Response, error) {
	method := r.HTTP.Method
	bucket, limit := "write:", 20
	if method == http.MethodGet {
		bucket, limit = "read:", 120
	}
	if err := r.RateLimit("recording-orphan-purge:"+bucket+r.Device, limit); err != nil {
		return api.Response{}, err
	}
	defer func() {
		_ = c.pauseOrphanPurgePolicy(r.Context(), r.Kernel())
	}()
	if err := r.Read(recordingAdmin); err != nil {
		return api.Response{}, err
	}
	if len(r.QueryPairs()) != 0 {
		return api.Response{}, api.Fail(400, "Orphan media removal requests take no query parameters.")
	}
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	parts := strings.Split(strings.TrimPrefix(path, orphanPurgePath+"/"), "/")
	if method == http.MethodGet {
		switch {
		case len(parts) == 1 && parts[0] == "status":
			return c.orphanPurgeStatus(r)
		case len(parts) == 1 && parts[0] == "operations":
			return c.orphanPurgeOperations(r)
		case len(parts) == 1 && parts[0] == "candidates":
			return c.orphanPurgeCandidates(r)
		case len(parts) == 2 && parts[0] == "operations" && fileeffects.ValidID(parts[1]):
			return c.orphanPurgeReceipt(r, parts[1], nil, false, false)
		}
	}
	if method == http.MethodPost && slices.Contains([]string{"policy-previews", "purge-previews", "reconcile-previews"}, parts[0]) &&
		(len(parts) == 1 || len(parts) == 3 && fileeffects.ValidID(parts[1]) && parts[2] == "confirm") {
		raw, err := r.ReadStrictJSON(recordingCleanupFields)
		if err != nil {
			return api.Response{}, err
		}
		if err := r.Read(recordingAdmin); err != nil {
			return api.Response{}, err
		}
		input, ok := raw.(*jsjson.Object)
		if !ok {
			return api.Response{}, api.Fail(400, orphanPurgeFields)
		}
		if hashes, ok := cleanupField(input, "hashes").([]any); ok && len(hashes) > 8 {
			return api.Response{}, api.Fail(400, "Choose 1 to 8 distinct private media ids of one staging.")
		}
		action := strings.TrimSuffix(parts[0], "-previews")
		if len(parts) == 1 {
			switch action {
			case "policy":
				return c.previewOrphanPurgePolicy(r, input)
			case "purge":
				return c.previewOrphanPurge(r, input)
			case "reconcile":
				return c.previewOrphanPurgeReconcile(r, input)
			}
		}
		digest, err := cleanupConfirmDigest(input)
		if err != nil {
			return api.Response{}, api.Fail(400, orphanPurgeFields)
		}
		switch action {
		case "policy":
			return c.confirmOrphanPurgePolicy(r, parts[1], digest)
		case "purge":
			return c.confirmOrphanPurge(r, parts[1], digest)
		case "reconcile":
			return c.confirmOrphanPurgeReconcile(r, parts[1], digest)
		}
	}
	return api.Response{}, api.Fail(404, "Unknown orphan media removal endpoint.")
}

type orphanPurgeStatusView struct {
	Policy             orphanPurgePolicyView `json:"policy"`
	StagingActive      bool                  `json:"stagingActive"`
	LifecycleActive    bool                  `json:"lifecycleActive"`
	Configured         bool                  `json:"configured"`
	Reasons            []string              `json:"reasons"`
	Reconcile          orphanReconciliation  `json:"reconcile"`
	EnableExplanation  string                `json:"enableExplanation"`
	DisableExplanation string                `json:"disableExplanation"`
}

func (c *recordingCleanup) orphanPurgeStatus(r *api.Request) (api.Response, error) {
	if err := c.settleOrphanPurgePolicy(r); err != nil {
		return api.Response{}, err
	}
	view := orphanPurgeStatusView{Configured: c.root != "", EnableExplanation: orphanPurgeEnable, DisableExplanation: orphanPurgeDisable}
	err := r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		row, err := orphanPurgePolicyRow(s)
		if err != nil {
			return err
		}
		view.Policy = orphanPurgePolicyDTO(row)
		facts, err := c.orphanPurgeFacts(s, row)
		if err != nil {
			return err
		}
		view.StagingActive, view.LifecycleActive = facts.Staging >= 0, facts.Lifecycle >= 0
		view.Reconcile, err = c.orphanPurgeReconcileStatus(s)
		if err != nil {
			return err
		}
		view.Reasons, err = c.orphanPurgeReasons(s, row)
		return err
	})
	return purgeResponse(200, view, err)
}

func (c *recordingCleanup) orphanPurgeInterrupted(q recordingQueries, unverified bool, limit int) ([]string, error) {
	table := "recording_orphan_purge_progress"
	has, err := cleanupHas(q, table)
	if err != nil || !has {
		return []string{}, err
	}
	where := "state IN ('running','interrupted')"
	if unverified {
		where = "verified=0 AND state NOT IN ('running','interrupted')"
	}
	rows, err := scanRows(q, "SELECT operation_id FROM recording_orphan_purge_progress WHERE "+where+" ORDER BY updated_at,operation_id LIMIT ?", limit+1)
	if err != nil {
		return nil, err
	}
	out := []string{}
	for _, row := range rows {
		id := scanText(row, "operation_id")
		if !c.activePurge(id) {
			out = append(out, id)
		}
	}
	return out[:min(limit, len(out))], nil
}

func (c *recordingCleanup) orphanPurgeStoppedOwners(q recordingQueries) ([]media.Row, error) {
	present, err := cleanupHas(q, "recording_orphan_claims")
	if err != nil || !present {
		return nil, err
	}
	rows, err := scanRows(q, `SELECT k.operation,c.lease_until FROM recording_orphan_claims k
		JOIN media_claims c ON c.id=k.claim_id AND c.owner=k.owner
		WHERE (CASE WHEN json_valid(k.plan) THEN json_extract(k.plan,'$.action') END)='purge'
		ORDER BY k.at,k.claim_id LIMIT 34`)
	if err != nil {
		return nil, err
	}
	return slices.DeleteFunc(rows, func(row media.Row) bool { return c.activePurge(scanText(row, "operation")) }), nil
}

func (c *recordingCleanup) orphanPurgeReconcileStatus(q recordingQueries) (orphanReconciliation, error) {
	out := orphanReconciliation{Reasons: []string{}}
	restored, err := cleanupExists(q, "SELECT 1 FROM settings WHERE key='recording_orphan_purge_restored'")
	if err != nil {
		return out, err
	}
	if restored {
		out.Reasons = append(out.Reasons, "restored")
	}
	running, err := c.orphanPurgeInterrupted(q, false, 1)
	if err != nil {
		return out, err
	}
	if len(running) > 0 {
		out.Reasons = append(out.Reasons, "interrupted")
	}
	unverified, err := c.orphanPurgeInterrupted(q, true, 1)
	if err != nil {
		return out, err
	}
	if len(unverified) > 0 {
		out.Reasons = append(out.Reasons, "unverified")
	}
	owners, err := c.orphanPurgeStoppedOwners(q)
	if len(owners) > 0 {
		out.Reasons = append(out.Reasons, "owners")
	}
	out.Required = len(out.Reasons) > 0
	return out, err
}

func orphanPurgeRow(q recordingQueries, id string) (media.Row, error) {
	return orphanOptionalRow(q, "recording_orphan_purge_operations", "SELECT * FROM recording_orphan_purge_operations WHERE id=?", id)
}

func orphanPurgeStage(q recordingQueries, id string) (media.Row, error) {
	return orphanOptionalRow(q, "recording_orphan_operations", "SELECT * FROM recording_orphan_operations WHERE id=? AND action='stage'", id)
}

func orphanStagePrivate(q recordingQueries, stage, hash string) (bool, error) {
	return cleanupExists(q, `SELECT 1 FROM recording_orphan_outcomes o JOIN recording_orphan_progress p ON p.operation_id=o.operation_id
		WHERE o.operation_id=? AND o.hash=? AND o.outcome='staged' AND o.location IN ('private','both')
		AND p.state NOT IN ('running','interrupted') AND p.verified=1 LIMIT 1`, stage, hash)
}

func orphanPurgeHolds(q recordingQueries, stage, hash string, except any) (bool, error) {
	present, err := cleanupHas(q, "recording_orphan_purge_items")
	if err != nil || !present {
		return false, err
	}
	return cleanupExists(q, `SELECT 1 FROM recording_orphan_purge_items i INDEXED BY recording_orphan_purge_items_source
		JOIN recording_orphan_purge_progress p ON p.operation_id=i.operation_id
		JOIN recording_orphan_purge_outcomes o ON o.operation_id=i.operation_id AND o.hash=i.hash
		WHERE i.owner=? AND i.hash=? AND i.operation_id IS NOT ?
		AND (p.state IN ('running','interrupted') OR p.verified=0 OR o.outcome IN ('pending','unknown','removed')) LIMIT 1`, stage, hash, except)
}

func orphanStageHasClaim(q recordingQueries, stage string) (bool, error) {
	return cleanupExists(q, `SELECT 1 FROM recording_orphan_claims k JOIN media_claims c ON c.id=k.claim_id AND c.owner=k.owner
		WHERE k.operation=? LIMIT 1`, stage)
}

func orphanPurgeRecoverable(q recordingQueries, stage, hash string) (bool, error) {
	private, err := orphanStagePrivate(q, stage, hash)
	if err != nil || !private {
		return false, err
	}
	held, err := orphanPurgeHolds(q, stage, hash, nil)
	if err != nil || held {
		return false, err
	}
	owned, err := orphanStageHasClaim(q, stage)
	if err != nil || owned {
		return false, err
	}
	matching, err := cleanupExists(q, `SELECT 1 FROM recording_orphan_operations r JOIN recording_orphan_outcomes o ON o.operation_id=r.id
		WHERE r.from_operation_id=? AND o.hash=? AND o.outcome='matching' LIMIT 1`, stage, hash)
	return !matching, err
}

type orphanPurgeItemView struct {
	Hash        string `json:"hash"`
	Bytes       int64  `json:"bytes"`
	Outcome     string `json:"outcome"`
	Recoverable bool   `json:"recoverable"`
}

type orphanPurgeCounts struct {
	Items        int   `json:"items"`
	Removed      int   `json:"removed"`
	Retained     int   `json:"retained"`
	Unknown      int   `json:"unknown"`
	RemovedBytes int64 `json:"removedBytes"`
	KeptBytes    int64 `json:"keptBytes"`
}

type orphanPurgeOperationView struct {
	ID         string                `json:"id"`
	Stage      string                `json:"stageOperationId"`
	Adopted    bool                  `json:"adopted"`
	CreatedAt  any                   `json:"createdAt"`
	Note       string                `json:"note"`
	State      string                `json:"state"`
	Active     bool                  `json:"active"`
	Items      []orphanPurgeItemView `json:"items"`
	Counts     orphanPurgeCounts     `json:"counts"`
	CanRecover bool                  `json:"canRecover"`
}

func orphanPurgeItemRows(q recordingQueries, op string) ([]media.Row, error) {
	return scanRows(q, `SELECT i.*,o.outcome FROM recording_orphan_purge_items i LEFT JOIN recording_orphan_purge_outcomes o
		ON o.operation_id=i.operation_id AND o.hash=i.hash WHERE i.operation_id=? ORDER BY i.ordinal`, op)
}

func (c *recordingCleanup) orphanPurgeOperationDTO(q recordingQueries, row media.Row) (*orphanPurgeOperationView, error) {
	id, stage := scanText(row, "id"), scanText(row, "stage_operation_id")
	progress, err := firstRow(q, "SELECT state FROM recording_orphan_purge_progress WHERE operation_id=?", id)
	if err != nil {
		return nil, err
	}
	state := scanText(progress, "state")
	if !slices.Contains([]string{"running", "complete", "partial", "not-removed", "unknown", "interrupted"}, state) {
		state = "interrupted"
	}
	out := &orphanPurgeOperationView{ID: id, Stage: stage, Adopted: row["adopted"].Truthy(), CreatedAt: row["created_at"].JS(), Note: scanText(row, "note"),
		State: state, Active: c.activePurge(id), Items: []orphanPurgeItemView{}}
	settled := state != "running" && state != "interrupted" && !out.Active
	items, err := orphanPurgeItemRows(q, id)
	if err != nil {
		return nil, err
	}
	for _, row := range items {
		item := orphanPurgeItemView{Hash: scanText(row, "hash"), Bytes: int64(api.Number(row["bytes"].JS())), Outcome: scanText(row, "outcome")}
		out.Counts.Items++
		switch item.Outcome {
		case "removed":
			out.Counts.Removed++
			out.Counts.RemovedBytes += item.Bytes
		case "retained":
			out.Counts.Retained++
			out.Counts.KeptBytes += item.Bytes
			if settled {
				has, err := cleanupHas(q, "recording_orphan_outcomes")
				if err != nil {
					return nil, err
				}
				if has {
					item.Recoverable, err = orphanPurgeRecoverable(q, stage, item.Hash)
					if err != nil {
						return nil, err
					}
				}
			}
		default:
			if item.Outcome != "pending" {
				item.Outcome = "unknown"
			}
			out.Counts.Unknown++
			out.Counts.KeptBytes += item.Bytes
		}
		out.CanRecover = out.CanRecover || item.Recoverable
		out.Items = append(out.Items, item)
	}
	return out, nil
}

type orphanPurgeReceipt struct {
	Operation  *orphanPurgeOperationView `json:"operation"`
	Reconciled *int                      `json:"reconciled"`
	Replayed   bool                      `json:"replayed"`
}

func (c *recordingCleanup) orphanPurgeReceipt(r *api.Request, id string, reconciled *int, replay, confirmation bool) (api.Response, error) {
	out := orphanPurgeReceipt{Reconciled: reconciled, Replayed: replay}
	err := r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		if id == "" {
			return nil
		}
		row, err := orphanPurgeRow(s, id)
		if err != nil {
			return err
		}
		if row == nil {
			if confirmation {
				return api.Fail(503, "This receipt is unavailable.")
			}
			return api.Fail(404, "This operation is unavailable.")
		}
		out.Operation, err = c.orphanPurgeOperationDTO(s, row)
		return err
	})
	if confirmation {
		return purgeResponse(200, out, err)
	}
	return purgeResponse(200, out.Operation, err)
}

type orphanPurgeOperationsView struct {
	Operations []*orphanPurgeOperationView `json:"operations"`
	More       bool                        `json:"more"`
}

func (c *recordingCleanup) orphanPurgeOperations(r *api.Request) (api.Response, error) {
	out := orphanPurgeOperationsView{Operations: []*orphanPurgeOperationView{}}
	err := r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		has, err := cleanupHas(s, "recording_orphan_purge_operations")
		if err != nil || !has {
			return err
		}
		rows, err := scanRows(s, "SELECT * FROM recording_orphan_purge_operations ORDER BY created_at DESC,id DESC LIMIT 21")
		if err != nil {
			return err
		}
		out.More = len(rows) > 20
		for _, row := range rows[:min(20, len(rows))] {
			op, err := c.orphanPurgeOperationDTO(s, row)
			if err != nil {
				return err
			}
			out.Operations = append(out.Operations, op)
		}
		return nil
	})
	return purgeResponse(200, out, err)
}

type orphanPurgeCandidateItem struct {
	Hash       string   `json:"hash"`
	Bytes      int64    `json:"bytes"`
	StagedAt   float64  `json:"stagedAt"`
	EligibleAt *float64 `json:"eligibleAt"`
}

type orphanPurgeCandidateStage struct {
	Operation string                     `json:"operationId"`
	CreatedAt float64                    `json:"createdAt"`
	Items     []orphanPurgeCandidateItem `json:"items"`
}

type orphanPurgeCandidatesView struct {
	Stagings []orphanPurgeCandidateStage `json:"stagings"`
	More     bool                        `json:"more"`
}

func (c *recordingCleanup) orphanPurgeCandidates(r *api.Request) (api.Response, error) {
	out := orphanPurgeCandidatesView{Stagings: []orphanPurgeCandidateStage{}}
	err := r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		for _, table := range []string{"recording_orphan_operations", "recording_orphan_outcomes"} {
			has, err := cleanupHas(s, table)
			if err != nil || !has {
				return err
			}
		}
		policy, err := orphanPurgePolicyRow(s)
		if err != nil {
			return err
		}
		rows, err := scanRows(s, `SELECT r.* FROM recording_orphan_operations r WHERE r.action='stage' AND EXISTS
			(SELECT 1 FROM recording_orphan_outcomes o WHERE o.operation_id=r.id AND o.outcome='staged' AND o.location IN ('private','both'))
			ORDER BY r.created_at DESC,r.id DESC LIMIT 21`)
		if err != nil {
			return err
		}
		out.More = len(rows) > 20
		for _, row := range rows[:min(20, len(rows))] {
			stage, at := scanText(row, "id"), api.Number(row["created_at"].JS())
			items, err := scanRows(s, "SELECT hash,bytes FROM recording_orphan_operation_items WHERE operation_id=? ORDER BY ordinal", stage)
			if err != nil {
				return err
			}
			view := orphanPurgeCandidateStage{Operation: stage, CreatedAt: at}
			for _, item := range items {
				hash := scanText(item, "hash")
				private, err := orphanStagePrivate(s, stage, hash)
				if err != nil {
					return err
				}
				if !private {
					continue
				}
				held, err := orphanPurgeHolds(s, stage, hash, nil)
				if err != nil {
					return err
				}
				if !held {
					candidate := orphanPurgeCandidateItem{Hash: hash, Bytes: int64(api.Number(item["bytes"].JS())), StagedAt: at}
					if policy != nil {
						eligible := at + orphanPurgeWindow(policy)*purgeDay
						candidate.EligibleAt = &eligible
					}
					view.Items = append(view.Items, candidate)
				}
			}
			if len(view.Items) > 0 {
				out.Stagings = append(out.Stagings, view)
			}
		}
		return nil
	})
	return purgeResponse(200, out, err)
}
