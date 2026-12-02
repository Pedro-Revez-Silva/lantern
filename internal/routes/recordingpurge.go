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

const recordingPurgePath = "manage/recording-purge"

var purgeReasonText = map[string]string{
	"policy-off":           "Permanent removal is off.",
	"policy-paused":        "Permanent removal is paused.",
	"lifecycle-off":        "Recording media actions must be on first.",
	"storage-unconfigured": "Recording storage is not configured.",
	"reconcile-required":   "The recording archive must be reconciled first.",
	"not-hidden":           "Only hidden media can be removed.",
	"other-operation":      "A later decision changed this recording.",
	"dwell":                "The media has not been hidden for the minimum time yet.",
	"not-finished":         "The recording is scheduled, capturing or still owned by a capture.",
	"window-open":          "The recording window has not ended yet.",
	"kept":                 "A permanent keep protects this recording.",
	"trim-pending":         "A trim of this recording is waiting or running.",
	"in-use":               "A player, capture, trim or unresolved media owner is using this recording.",
	"purged":               "The media was already permanently removed.",
}

type purgeStatusView struct {
	Policy             purgePolicyView      `json:"policy"`
	LifecycleActive    bool                 `json:"lifecycleActive"`
	Configured         bool                 `json:"configured"`
	Reconcile          orphanReconciliation `json:"reconcile"`
	EnableExplanation  string               `json:"enableExplanation"`
	DisableExplanation string               `json:"disableExplanation"`
}

type purgeRecordingView struct {
	RecordingID string                   `json:"recordingId"`
	Title       string                   `json:"title"`
	State       string                   `json:"state"`
	Revision    int64                    `json:"revision"`
	Operation   any                      `json:"operationId"`
	HiddenAt    any                      `json:"hiddenAt"`
	EligibleAt  any                      `json:"eligibleAt"`
	Kept        bool                     `json:"kept"`
	CanPurge    bool                     `json:"canPurge"`
	Reasons     []string                 `json:"reasons"`
	Purge       *purgeOperationView      `json:"purge"`
	Return      *purgeReturnAvailability `json:"return"`
}

type purgeReturnAvailability struct {
	CanReview bool     `json:"canReview"`
	Reasons   []string `json:"reasons"`
	Latest    any      `json:"latest"`
}

type purgeCounts struct {
	Candidates   int64 `json:"candidates"`
	Removed      int64 `json:"removed"`
	Shared       int64 `json:"shared"`
	InUse        int64 `json:"inUse"`
	Retained     int64 `json:"retained"`
	Staged       int64 `json:"staged"`
	Unknown      int64 `json:"unknown"`
	Missing      int64 `json:"missing"`
	RemovedBytes int64 `json:"removedBytes"`
	ChargedBytes int64 `json:"chargedBytes"`
}

type purgeOperationView struct {
	ID          string                   `json:"id"`
	Action      string                   `json:"action"`
	From        any                      `json:"fromOperationId"`
	CreatedAt   any                      `json:"createdAt"`
	Note        string                   `json:"note"`
	State       string                   `json:"state"`
	Active      bool                     `json:"active"`
	Items       []purgeOperationItemView `json:"items"`
	Counts      purgeCounts              `json:"counts"`
	CanContinue bool                     `json:"canContinue"`
}

type purgeOperationItemView struct {
	RecordingID string `json:"recordingId"`
	Title       string `json:"title"`
	Current     string `json:"current"`
}

func purgeRefusal(reasons ...string) error {
	messages := make([]string, 0, len(reasons))
	for _, reason := range reasons {
		if message := purgeReasonText[reason]; !slices.Contains(messages, message) {
			messages = append(messages, message)
		}
	}
	return api.Fail(409, "This media cannot be permanently removed now. "+strings.Join(messages, " ")+" Nothing was changed.")
}

func (c *recordingCleanup) purgeHTTP(r *api.Request) (api.Response, error) {
	method := r.HTTP.Method
	bucket, limit := "write:", 20
	if method == http.MethodGet {
		bucket, limit = "read:", 120
	}
	if err := r.RateLimit("recording-purge:"+bucket+r.Device, limit); err != nil {
		return api.Response{}, err
	}
	if err := r.Read(recordingAdmin); err != nil {
		return api.Response{}, err
	}
	if len(r.QueryPairs()) != 0 {
		return api.Response{}, api.Fail(400, "Recording removal requests take no query parameters.")
	}
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	parts := strings.Split(strings.TrimPrefix(path, recordingPurgePath+"/"), "/")
	if method == http.MethodGet {
		switch {
		case len(parts) == 1 && parts[0] == "status":
			return c.purgeStatus(r)
		case len(parts) == 2 && parts[0] == "recordings" && fileeffects.ValidID(parts[1]):
			return c.purgeRecording(r, parts[1])
		case len(parts) == 2 && parts[0] == "operations" && fileeffects.ValidID(parts[1]):
			return c.purgeReceipt(r, parts[1], nil, false, false)
		case len(parts) == 2 && parts[0] == "returns" && fileeffects.ValidID(parts[1]):
			return c.purgeReturnReceipt(r, parts[1], false, false)
		}
	}
	if method == http.MethodPost && slices.Contains([]string{"policy-previews", "purge-previews", "continue-previews", "reconcile-previews", "return-previews"}, parts[0]) &&
		(len(parts) == 1 || len(parts) == 3 && fileeffects.ValidID(parts[1]) && parts[2] == "confirm") {
		input, err := r.ReadStrictJSON(recordingCleanupFields)
		if err != nil {
			return api.Response{}, err
		}
		if err := r.Read(recordingAdmin); err != nil {
			return api.Response{}, err
		}
		action := strings.TrimSuffix(parts[0], "-previews")
		if len(parts) == 1 {
			switch action {
			case "policy":
				return c.previewPurgePolicy(r, input)
			case "reconcile":
				return c.previewPurgeReconcile(r, input)
			case "return":
				return c.previewPurgeReturn(r, input)
			default:
				return c.previewPurge(r, action, input)
			}
		}
		digest, err := cleanupConfirmDigest(input)
		if err != nil {
			if action == "return" {
				return api.Response{}, api.Fail(400, returnFields)
			}
			return api.Response{}, api.Fail(400, purgeFields)
		}
		switch action {
		case "policy":
			return c.confirmPurgePolicy(r, parts[1], digest)
		case "reconcile":
			return c.confirmPurgeReconcile(r, parts[1], digest)
		case "return":
			return c.confirmPurgeReturn(r, parts[1], digest)
		default:
			return c.confirmPurge(r, action, parts[1], digest)
		}
	}
	return api.Response{}, api.Fail(404, "Unknown recording removal endpoint.")
}

func (c *recordingCleanup) activePurge(op string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.purgeRuns[op]
}

func (c *recordingCleanup) setPurgeRun(op string, active bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !active {
		delete(c.purgeRuns, op)
		return
	}
	if c.purgeRuns == nil {
		c.purgeRuns = make(map[string]bool)
	}
	c.purgeRuns[op] = true
}

func (c *recordingCleanup) markPurgeJournalAhead(ahead bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.purgeJournalAhead = ahead
}

func (c *recordingCleanup) purgeInterrupted(q recordingQueries) ([]string, error) {
	interrupted := []string{}
	for _, table := range []string{"recording_purge_progress", "recording_purge_return_progress"} {
		has, err := cleanupHas(q, table)
		if err != nil {
			return nil, err
		}
		if !has {
			continue
		}
		column := "operation_id"
		if table == "recording_purge_return_progress" {
			column = "return_id"
		}
		rows, err := scanRows(q, "SELECT "+column+" AS id FROM "+table+" WHERE state IN ('running','interrupted') ORDER BY "+column)
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			op := scanText(row, "id")
			if !c.activePurge(op) {
				interrupted = append(interrupted, op)
			}
		}
	}
	return interrupted, nil
}

func (c *recordingCleanup) purgeStoppedOwners(q recordingQueries) ([]media.Row, error) {
	has, err := cleanupHas(q, "recording_purge_claims")
	if !has || err != nil {
		return nil, err
	}
	rows, err := scanRows(q, `SELECT p.*,c.lease_until FROM recording_purge_claims p
		JOIN media_claims c ON c.id=p.claim_id AND c.owner=p.owner ORDER BY p.at,p.claim_id`)
	if err != nil {
		return nil, err
	}
	return slices.DeleteFunc(rows, func(row media.Row) bool { return c.activePurge(scanText(row, "operation_id")) }), nil
}

func purgeRestored(q recordingQueries) (bool, error) {
	return cleanupExists(q, "SELECT 1 FROM settings WHERE key='recording_purge_restored'")
}

func (c *recordingCleanup) purgeReconcileStatus(q recordingQueries) (orphanReconciliation, error) {
	out := orphanReconciliation{Reasons: []string{}}
	restored, err := purgeRestored(q)
	if err != nil {
		return out, err
	}
	if restored {
		out.Reasons = append(out.Reasons, "restored")
	}
	runs, err := c.purgeInterrupted(q)
	if err != nil {
		return out, err
	}
	if len(runs) != 0 {
		out.Reasons = append(out.Reasons, "interrupted")
	}
	c.mu.Lock()
	ahead := c.purgeJournalAhead
	c.mu.Unlock()
	if ahead {
		out.Reasons = append(out.Reasons, "journal-ahead")
	}
	owners, err := c.purgeStoppedOwners(q)
	if err != nil {
		return out, err
	}
	if len(owners) != 0 {
		out.Reasons = append(out.Reasons, "owners")
	}
	out.Required = len(out.Reasons) != 0
	return out, nil
}

func (c *recordingCleanup) purgeStatus(r *api.Request) (api.Response, error) {
	if err := c.settlePurgePolicy(r); err != nil {
		return api.Response{}, err
	}
	out := purgeStatusView{Configured: c.root != "", EnableExplanation: purgeEnable, DisableExplanation: purgeDisable}
	err := r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		row, err := purgePolicyRow(s)
		if err != nil {
			return err
		}
		out.Policy = purgePolicyDTO(row)
		revision, err := c.purgeLifecycleRevision(s)
		if err != nil {
			return err
		}
		out.LifecycleActive = revision >= 0
		out.Reconcile, err = c.purgeReconcileStatus(s)
		return err
	})
	return purgeResponse(200, out, err)
}

func purgeFinished(row media.Row) bool {
	return slices.Contains([]string{"complete", "partial", "failed", "cancelled", "blocked"}, scanText(row, "state")) && !row["lease_owner"].Truthy()
}

func purgeAvailability(q recordingQueries, id string) (lifecycleMedia, error) {
	present, err := cleanupHas(q, "dvr_recording_media")
	if err != nil || !present {
		return lifecycleMedia{State: "available"}, err
	}
	current, err := lifecycleAvailability(q, id)
	if err == nil && current.Revision != 0 {
		if _, ok := cleanupRevision(current.Changed); !ok {
			err = api.Fail(503, "Recording media availability is unreadable. Nothing was changed.")
		}
	}
	return current, err
}

func purgeEligibleAt(hiddenAt any, policy media.Row) float64 {
	switch dwell := policy["dwell_ms"].JS(); dwell.(type) {
	case string, jsjson.Uint8Array:
		return api.Number(api.JSString(hiddenAt) + api.JSString(dwell))
	default:
		return api.Number(hiddenAt) + purgeDwell(policy)
	}
}

func (c *recordingCleanup) purgeRecordingReasons(s *api.Scope, row media.Row, current lifecycleMedia, policy media.Row, claims bool) ([]string, bool, bool, error) {
	var reasons []string
	if c.root == "" {
		reasons = append(reasons, "storage-unconfigured")
	}
	if policy != nil {
		reconcile, err := c.purgeReconcileStatus(s)
		if err != nil {
			return nil, false, false, err
		}
		if reconcile.Required {
			reasons = append(reasons, "reconcile-required")
		}
	}
	ownHide := false
	switch current.State {
	case "purged":
		reasons = append(reasons, "purged")
	case "hidden":
		var err error
		ownHide, err = lifecycleOwnHide(s, current.Operation)
		if err != nil {
			return nil, false, false, err
		}
		if !ownHide {
			reasons = append(reasons, "other-operation")
		} else if purgeEligibleAt(current.Changed, policy) > float64(s.Now()) {
			reasons = append(reasons, "dwell")
		}
	default:
		reasons = append(reasons, "not-hidden")
	}
	if !purgeFinished(row) {
		reasons = append(reasons, "not-finished")
	}
	if api.Number(row["ends_at"].JS()) > float64(s.Now()) {
		reasons = append(reasons, "window-open")
	}
	id := scanText(row, "id")
	_, kept, err := lifecycleRecordingKeeps(s, id)
	if err != nil {
		return nil, false, false, err
	}
	if kept {
		reasons = append(reasons, "kept")
	}
	trim, err := lifecycleTrimPending(s, id)
	if err != nil {
		return nil, false, false, err
	}
	if trim {
		reasons = append(reasons, "trim-pending")
	}
	if claims {
		conflict, err := s.ClaimConflict("lifecycle", api.RecordingScope(id))
		if err != nil {
			return nil, false, false, err
		}
		if conflict {
			reasons = append(reasons, "in-use")
		}
	}
	return reasons, kept, ownHide, nil
}

func (c *recordingCleanup) purgeRecording(r *api.Request, id string) (api.Response, error) {
	if err := c.settlePurgePolicy(r); err != nil {
		return api.Response{}, err
	}
	var out purgeRecordingView
	err := r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		row, err := lifecycleRecordingRow(s, id)
		if err != nil {
			return err
		}
		current, err := purgeAvailability(s, id)
		if err != nil {
			return err
		}
		policy, err := purgePolicyRow(s)
		if err != nil {
			return err
		}
		reasons, err := c.purgePolicyReasons(s, policy)
		if err != nil {
			return err
		}
		recordingReasons, kept, ownHide, err := c.purgeRecordingReasons(s, row, current, policy, true)
		if err != nil {
			return err
		}
		out = purgeRecordingView{RecordingID: id, Title: scanText(row, "title"), State: current.State, Revision: current.Revision,
			Operation: current.Operation, Kept: kept, Reasons: append(reasons, recordingReasons...)}
		out.CanPurge = len(out.Reasons) == 0
		if ownHide {
			out.HiddenAt = current.Changed
			out.EligibleAt = purgeEligibleAt(current.Changed, policy)
		}
		if policy != nil {
			out.Return, err = c.returnAvailability(s, id, current)
			if err != nil {
				return err
			}
		}
		op, _ := current.Operation.(string)
		if current.State == "purged" && op != "" {
			opRow, err := purgeOperationRow(s, op)
			if opRow != nil && err == nil {
				out.Purge, err = c.purgeOperationDTO(s, opRow)
			}
			return err
		}
		return nil
	})
	return purgeResponse(200, out, err)
}

func purgeOperationRow(q recordingQueries, op string) (media.Row, error) {
	return orphanOptionalRow(q, "recording_purge_operations", "SELECT * FROM recording_purge_operations WHERE id=?", op)
}

func purgeProgress(q recordingQueries, op string) (string, error) {
	progress, err := firstRow(q, "SELECT state FROM recording_purge_progress WHERE operation_id=?", op)
	if progress == nil {
		return "interrupted", err
	}
	return scanText(progress, "state"), err
}

func purgeOperationItems(q recordingQueries, op string) ([]media.Row, error) {
	return scanRows(q, "SELECT * FROM recording_purge_operation_items WHERE operation_id=? ORDER BY ordinal", op)
}

func purgeOperationAssets(q recordingQueries, op string) ([]media.Row, error) {
	return scanRows(q, "SELECT * FROM recording_purge_assets WHERE operation_id=? ORDER BY ordinal", op)
}

func (c *recordingCleanup) purgeOperationDTO(q recordingQueries, row media.Row) (*purgeOperationView, error) {
	op := scanText(row, "id")
	progress, err := purgeProgress(q, op)
	if err != nil {
		return nil, err
	}
	out := &purgeOperationView{op, scanText(row, "action"), row["from_operation_id"].JS(), row["created_at"].JS(), scanText(row, "note"),
		progress, c.activePurge(op), []purgeOperationItemView{}, purgeCounts{}, false}
	assets, err := purgeOperationAssets(q, op)
	if err != nil {
		return nil, err
	}
	for _, asset := range assets {
		out.Counts.Candidates++
		bytes := int64(api.Number(asset["bytes"].JS()))
		switch scanText(asset, "outcome") {
		case "removed":
			out.Counts.Removed++
			out.Counts.RemovedBytes += bytes
		case "shared":
			out.Counts.Shared++
		case "missing":
			out.Counts.Missing++
		default:
			switch scanText(asset, "outcome") {
			case "in-use":
				out.Counts.InUse++
			case "retained", "pending":
				out.Counts.Retained++
			case "staged":
				out.Counts.Staged++
			default:
				out.Counts.Unknown++
			}
			out.Counts.ChargedBytes += bytes
		}
	}
	items, err := scanRows(q, `SELECT i.recording_id,r.title FROM recording_purge_operation_items i LEFT JOIN dvr_recordings r
		ON r.id=i.recording_id WHERE i.operation_id=? ORDER BY i.ordinal`, op)
	if err != nil {
		return nil, err
	}
	for _, item := range items {
		id := scanText(item, "recording_id")
		data := purgeOperationItemView{id, "Unknown recording", "purged"}
		if item["title"].JS() != nil {
			current, err := purgeAvailability(q, id)
			if err != nil {
				return nil, err
			}
			data.Title, data.Current = scanText(item, "title"), current.State
		}
		out.Items = append(out.Items, data)
	}
	if slices.Contains([]string{"partial", "not-moved", "unknown"}, progress) {
		out.CanContinue, err = canContinuePurge(q, op)
	}
	return out, err
}

type purgeReceiptView struct {
	Operation  *purgeOperationView `json:"operation"`
	Reconciled *int                `json:"reconciled"`
	Replayed   bool                `json:"replayed"`
}

func (c *recordingCleanup) purgeReceipt(r *api.Request, op string, reconciled *int, replay, confirmation bool) (api.Response, error) {
	out := purgeReceiptView{Reconciled: reconciled, Replayed: replay}
	err := r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		if op == "" {
			return nil
		}
		row, err := purgeOperationRow(s, op)
		if err != nil {
			return err
		}
		if row == nil {
			if confirmation {
				return api.Fail(503, "This receipt is unavailable.")
			}
			return api.Fail(404, "This operation is unavailable.")
		}
		out.Operation, err = c.purgeOperationDTO(s, row)
		return err
	})
	if !confirmation {
		return purgeResponse(200, out.Operation, err)
	}
	return purgeResponse(200, out, err)
}
