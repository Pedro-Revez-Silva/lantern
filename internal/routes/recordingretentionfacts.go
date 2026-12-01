package routes

import (
	"encoding/json"
	"math"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/media"
)

const recordingRetentionDay = 86400000
const recordingRetentionRefusal = "Recording retention requires an unrestricted native server administrator."
const recordingRetentionFields = "Check the recording retention fields."

var recordingRetentionReasons = map[string]string{
	"policy-changed":       "The retention policy changed after this proposal.",
	"not-in-scope":         "The recording owner is not selected in the policy.",
	"owner-inactive":       "The recording owner is disabled or unavailable.",
	"not-finished":         "The recording is scheduled, capturing or still owned by a capture.",
	"window-open":          "The recording window has not ended yet.",
	"no-media":             "The recording has no captured media.",
	"not-available":        "The media is not currently available.",
	"kept":                 "A permanent keep protects this recording.",
	"protection-unknown":   "Lantern could not confirm this recording’s protection.",
	"trim-pending":         "A trim of this recording is waiting or running.",
	"in-use":               "A player, capture, trim or unresolved media owner is using this recording.",
	"recent-activity":      "Someone saved progress on this recording in the last 24 hours.",
	"activity-unreadable":  "Saved progress on this recording is unreadable or in the future.",
	"not-completed":        "Its owner has not completed it (no valid completed progress).",
	"too-recent":           "It is newer than the retention period.",
	"decided":              "It was already decided under this policy revision.",
	"storage-unconfigured": "Recording storage is not configured.",
	"reconcile-required":   "The recording archive needs reconciliation first.",
}

type retentionSnapshot struct {
	ID       string `json:"id"`
	Owner    string `json:"owner"`
	Title    string `json:"title"`
	Basis    string `json:"basis"`
	Revision int64  `json:"revision"`
	BasisAt  int64  `json:"basisAt"`
	Source   string `json:"source"`
	Progress string `json:"progress"`
}

type recordingRetentionPolicy struct {
	Row         media.Row
	State       string
	Revision    int64
	Basis, Mode string
	Days        int64
	Owners      []string
}

func retentionStoredPolicy(q recordingQueries) (recordingRetentionPolicy, error) {
	out := recordingRetentionPolicy{}
	row, err := firstRow(q, "SELECT * FROM recording_retention_policy WHERE id='recordings'")
	if err != nil {
		return out, err
	}
	if row == nil {
		return out, api.Fail(503, "Recording retention settings are unavailable.")
	}
	owners, err := retentionOwnerIDs(row)
	if err != nil {
		return out, err
	}
	return recordingRetentionPolicy{row, scanText(row, "state"), policyRevision(row), scanText(row, "basis"), scanText(row, "mode"), int64(api.Number(row["days"].JS())), owners}, nil
}

func retentionOwnerIDs(row media.Row) ([]string, error) {
	var owners []string
	if err := json.Unmarshal([]byte(scanText(row, "owners")), &owners); err != nil || owners == nil {
		return nil, api.Fail(503, "Recording retention settings are unreadable. Nothing was changed.")
	}
	return owners, nil
}

func retentionOwner(q recordingQueries, id string) (media.Row, error) {
	return firstRow(q, `SELECT p.id,p.name,p.disabled,p.account_id,a.name account_name,a.disabled account_disabled
		FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?`, id)
}

func activeRetentionOwner(row media.Row) bool {
	return row != nil && !row["disabled"].Truthy() && !row["account_disabled"].Truthy() &&
		scanText(row, "account_id") != api.DemoHousehold
}

func retentionOwnerFacts(q recordingQueries, owners []string) (string, bool, error) {
	facts := make([][]any, 0, len(owners))
	active := len(owners) != 0
	for _, id := range owners {
		row, err := retentionOwner(q, id)
		if err != nil {
			return "", false, err
		}
		active = active && activeRetentionOwner(row)
		if row == nil {
			facts = append(facts, []any{id, nil})
			continue
		}
		facts = append(facts, []any{row["id"].JS(), row["account_id"].JS(), row["disabled"].JS(), row["account_disabled"].JS()})
	}
	digest, err := cleanupDigest(facts)
	return digest, active, err
}

func (c *recordingCleanup) archiveFingerprint(q recordingQueries) (string, error) {
	identity, err := firstRow(q, "SELECT value FROM settings WHERE key='recording_storage_id'")
	if err != nil {
		return "", err
	}
	var root any
	if c.root != "" {
		root = c.root
	}
	return cleanupDigest([]any{root, identity["value"].JS()})
}

func retentionReconciliation(q recordingQueries) (bool, error) {
	return cleanupExists(q, `SELECT 1 WHERE
	    EXISTS (SELECT 1 FROM settings WHERE key='recording_purge_restored')
	 OR EXISTS (SELECT 1 FROM recording_purge_progress WHERE state IN ('running','interrupted'))
	 OR EXISTS (SELECT 1 FROM recording_purge_return_progress WHERE state IN ('running','interrupted'))
	 OR EXISTS (SELECT 1 FROM recording_purge_claims p JOIN media_claims c ON c.id=p.claim_id AND c.owner=p.owner)`)
}

type retentionProgress struct {
	Profile   any `json:"profile_id"`
	Position  any `json:"position"`
	Duration  any `json:"duration"`
	Completed any `json:"completed"`
	UpdatedAt any `json:"updated_at"`
}

func retentionValidTime(value any, at int64) (int64, bool) {
	stamp, safe := cleanupRevision(value)
	return stamp, safe && stamp <= at
}

func completedRetentionProgress(p retentionProgress, at int64) (int64, bool) {
	position, gotPosition := p.Position.(float64)
	duration, gotDuration := p.Duration.(float64)
	completed, _ := p.Completed.(float64)
	updated, validTime := retentionValidTime(p.UpdatedAt, at)
	if !gotPosition || !gotDuration || completed != 1 || duration <= 0 ||
		math.IsNaN(position) || math.IsNaN(duration) || math.IsInf(position, 0) || math.IsInf(duration, 0) ||
		position < duration*0.95 || position > duration+1 || !validTime || updated == 0 {
		return 0, false
	}
	return updated, true
}

func (c *recordingCleanup) inspectRetention(s *api.Scope, policy recordingRetentionPolicy, row media.Row, claims, decisions bool) (retentionSnapshot, []string, error) {
	now := s.Now()
	recording, owner := scanText(row, "id"), scanText(row, "profile_id")
	info := retentionSnapshot{ID: recording, Owner: owner, Title: cleanupText(row["title"].JS()), Basis: policy.Basis, Revision: -1, BasisAt: -1}
	if info.Basis == "" {
		info.Basis = "completion"
	}
	reasons, err := c.retentionMediaReasons(s, policy, row, claims)
	if err != nil {
		return info, nil, err
	}
	availability, readErr := lifecycleAvailability(s, recording)
	if readErr == nil {
		info.Revision = availability.Revision
	}
	rows, err := scanRows(s, "SELECT profile_id,position,duration,completed,updated_at FROM dvr_progress WHERE recording_id=? ORDER BY profile_id", recording)
	if err != nil {
		return info, nil, err
	}
	progress := make([]retentionProgress, 0, len(rows))
	var ownerProgress retentionProgress
	var latest int64 = -1
	valid := true
	for _, row := range rows {
		p := retentionProgress{row["profile_id"].JS(), row["position"].JS(), row["duration"].JS(), row["completed"].JS(), row["updated_at"].JS()}
		progress = append(progress, p)
		if p.Profile == owner {
			ownerProgress = p
		}
		if at, ok := retentionValidTime(p.UpdatedAt, now); ok {
			latest = max(latest, at)
		} else {
			valid = false
		}
	}
	switch {
	case !valid:
		reasons = append(reasons, "activity-unreadable")
	case latest >= now-recordingRetentionDay:
		reasons = append(reasons, "recent-activity")
	}
	cutoff := now - policy.Days*recordingRetentionDay
	if policy.Days == 0 {
		cutoff = now - 3650*recordingRetentionDay
	}
	switch policy.Basis {
	case "completion":
		at, complete := completedRetentionProgress(ownerProgress, now)
		switch {
		case !complete:
			reasons = append(reasons, "not-completed")
		case at >= cutoff:
			reasons = append(reasons, "too-recent")
		default:
			info.BasisAt = at
		}
	case "age":
		ended, safe := cleanupRevision(row["ends_at"].JS())
		updated, valid := retentionValidTime(row["updated_at"].JS(), now)
		if !safe || ended >= cutoff || !valid || updated >= cutoff {
			reasons = append(reasons, "too-recent")
		} else {
			info.BasisAt = ended
		}
	default:
		reasons = append(reasons, "policy-changed")
	}
	if decisions {
		decided, err := cleanupExists(s, "SELECT 1 FROM recording_retention_decisions WHERE policy_revision=? AND recording_id=?", policy.Revision, recording)
		if err != nil {
			return info, nil, err
		}
		if decided {
			reasons = append(reasons, "decided")
		}
	}
	fragments, err := firstRow(s, "SELECT COUNT(*) n,MAX(f.rowid) last FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=?", recording)
	if err != nil {
		return info, nil, err
	}
	info.Source, err = cleanupDigest([]any{row["profile_id"].JS(), row["channel_id"].JS(), row["state"].JS(), row["starts_at"].JS(),
		row["ends_at"].JS(), row["updated_at"].JS(), row["lease_owner"].JS(), row["master"].JS(), row["age_rating"].JS(), fragments["n"].JS(), fragments["last"].JS()})
	if err != nil {
		return info, nil, err
	}
	info.Progress, err = cleanupDigest(progress)
	return info, reasons, err
}

func (c *recordingCleanup) retentionMediaReasons(s *api.Scope, policy recordingRetentionPolicy, row media.Row, claims bool) ([]string, error) {
	now := s.Now()
	recording, owner := scanText(row, "id"), scanText(row, "profile_id")
	reasons := []string{}
	if !slices.Contains(policy.Owners, owner) {
		reasons = append(reasons, "not-in-scope")
	} else {
		owner, err := retentionOwner(s, owner)
		if err != nil {
			return nil, err
		}
		if !activeRetentionOwner(owner) {
			reasons = append(reasons, "owner-inactive")
		}
	}
	if c.root == "" {
		reasons = append(reasons, "storage-unconfigured")
	}
	reconcile, err := retentionReconciliation(s)
	if err != nil {
		return nil, err
	}
	if reconcile {
		reasons = append(reasons, "reconcile-required")
	}
	terminal := slices.Contains([]string{"complete", "partial", "failed", "cancelled", "blocked"}, scanText(row, "state"))
	if !terminal || row["lease_owner"].JS() != nil {
		reasons = append(reasons, "not-finished")
	}
	if _, ok := retentionValidTime(row["ends_at"].JS(), now); !ok {
		reasons = append(reasons, "window-open")
	}
	hasMedia, err := lifecycleContainsMedia(s, row)
	if err != nil {
		return nil, err
	}
	if !hasMedia {
		reasons = append(reasons, "no-media")
	}
	available, err := lifecycleAvailability(s, recording)
	if err != nil || available.State != "available" {
		reasons = append(reasons, "not-available")
	}
	_, kept, err := lifecycleRecordingKeeps(s, recording)
	if err != nil {
		reasons = append(reasons, "protection-unknown")
	} else if kept {
		reasons = append(reasons, "kept")
	}
	trim, err := lifecycleTrimPending(s, recording)
	if err != nil {
		return nil, err
	}
	if trim {
		reasons = append(reasons, "trim-pending")
	}
	if claims {
		inUse, err := s.ClaimConflict("lifecycle", api.RecordingScope(recording))
		if err != nil {
			return nil, err
		}
		if inUse {
			reasons = append(reasons, "in-use")
		}
	}
	return reasons, nil
}

func retentionRefused(reasons []string) error {
	seen := map[string]bool{}
	text := []string{"This recording cannot be hidden by retention now."}
	for _, reason := range reasons {
		if !seen[reason] {
			text = append(text, recordingRetentionReasons[reason])
			seen[reason] = true
		}
	}
	return api.Fail(409, strings.Join(append(text, "Nothing was changed."), " "))
}
