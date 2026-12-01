package routes

import (
	"net/http"
	"slices"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/media"
)

const orphanOperationsPath = "manage/recording-orphans/operations"

type orphanOperationItem struct {
	Hash        string `json:"hash"`
	Bytes       int64  `json:"bytes"`
	Outcome     string `json:"outcome"`
	Location    string `json:"location"`
	Recoverable bool   `json:"recoverable"`
	Removed     bool   `json:"removed"`
}

type orphanOperationCounts struct {
	Items        int   `json:"items"`
	Staged       int   `json:"staged"`
	Returned     int   `json:"returned"`
	Matching     int   `json:"matching"`
	NotMoved     int   `json:"notMoved"`
	Conflict     int   `json:"conflict"`
	Unknown      int   `json:"unknown"`
	Missing      int   `json:"missing"`
	Removed      int   `json:"removed"`
	PrivateBytes int64 `json:"privateBytes"`
}

func (c *orphanOperationCounts) include(stage bool, item orphanOperationItem) {
	c.Items++
	switch item.Outcome {
	case "staged":
		c.Staged++
	case "returned":
		c.Returned++
	case "matching":
		c.Matching++
	case "not-moved":
		c.NotMoved++
	case "conflict":
		c.Conflict++
	case "unknown", "pending":
		c.Unknown++
	}
	if item.Removed {
		c.Removed++
	} else if item.Outcome == "missing" || item.Location == "missing" {
		c.Missing++
	}
	if stage && (item.Location == "private" || item.Location == "both") {
		c.PrivateBytes += item.Bytes
	}
}

type orphanOperationView struct {
	ID              string                `json:"id"`
	Action          string                `json:"action"`
	Adopted         bool                  `json:"adopted"`
	FromOperationID any                   `json:"fromOperationId"`
	CreatedAt       any                   `json:"createdAt"`
	Note            any                   `json:"note"`
	State           string                `json:"state"`
	Active          bool                  `json:"active"`
	Items           []orphanOperationItem `json:"items"`
	Counts          orphanOperationCounts `json:"counts"`
	CanRecover      bool                  `json:"canRecover"`
}

type orphanOperationsView struct {
	Operations []orphanOperationView `json:"operations"`
	More       bool                  `json:"more"`
}

func orphanSourceSettled(q recordingQueries, progress media.Row, op string) (bool, error) {
	state := scanText(progress, "state")
	if state == "" || state == "running" || state == "interrupted" || api.Number(progress["verified"].JS()) != 1 {
		return false, nil
	}
	claim, err := cleanupExists(q, `SELECT 1 FROM recording_orphan_claims k
		JOIN media_claims c ON c.id=k.claim_id AND c.owner=k.owner WHERE k.operation=? LIMIT 1`, op)
	return !claim, err
}

func orphanRemovalFacts(q recordingQueries, stage, hash string) (removed, holds bool, err error) {
	for _, table := range []string{"recording_orphan_purge_items", "recording_orphan_purge_progress", "recording_orphan_purge_outcomes"} {
		has, err := cleanupHas(q, table)
		if !has || err != nil {
			return false, false, err
		}
	}
	removed, err = cleanupExists(q, `SELECT 1 FROM recording_orphan_purge_items i INDEXED BY recording_orphan_purge_items_source
		JOIN recording_orphan_purge_outcomes o ON o.operation_id=i.operation_id AND o.hash=i.hash
		WHERE i.owner=? AND i.hash=? AND o.outcome='removed' LIMIT 1`, stage, hash)
	if err != nil || removed {
		return removed, removed, err
	}
	holds, err = cleanupExists(q, `SELECT 1 FROM recording_orphan_purge_items i INDEXED BY recording_orphan_purge_items_source
		JOIN recording_orphan_purge_progress p ON p.operation_id=i.operation_id
		JOIN recording_orphan_purge_outcomes o ON o.operation_id=i.operation_id AND o.hash=i.hash
		WHERE i.owner=? AND i.hash=? AND (p.state IN ('running','interrupted') OR p.verified=0
			OR o.outcome IN ('pending','unknown','removed')) LIMIT 1`, stage, hash)
	return removed, holds, err
}

func orphanRecoveryBlocked(q recordingQueries, stage, hash string) (bool, error) {
	matching, err := cleanupExists(q, `SELECT 1 FROM recording_orphan_operations r JOIN recording_orphan_outcomes o
		ON o.operation_id=r.id WHERE r.from_operation_id=? AND o.hash=? AND o.outcome='matching' LIMIT 1`, stage, hash)
	if matching || err != nil {
		return matching, err
	}
	return cleanupExists(q, `SELECT 1 FROM recording_orphan_operations r JOIN recording_orphan_progress p ON p.operation_id=r.id
		JOIN recording_orphan_outcomes o ON o.operation_id=r.id WHERE r.from_operation_id=? AND o.hash=?
		AND (p.state IN ('running','interrupted') OR o.outcome IN ('pending','unknown')) LIMIT 1`, stage, hash)
}

func (c *recordingCleanup) orphanOperationView(q recordingQueries, row media.Row, archiveReady bool) (orphanOperationView, error) {
	dto := orphanOperationView{
		ID: scanText(row, "id"), Action: scanText(row, "action"), Adopted: api.Number(row["adopted"].JS()) != 0,
		FromOperationID: row["from_operation_id"].JS(), CreatedAt: row["created_at"].JS(), Note: row["note"].JS(),
		State: "interrupted", Items: []orphanOperationItem{},
	}
	dto.Active = c.activePurge(dto.ID)
	progress, err := firstRow(q, "SELECT state,verified FROM recording_orphan_progress WHERE operation_id=?", dto.ID)
	if err != nil {
		return dto, err
	}
	if state := scanText(progress, "state"); state != "" {
		dto.State = state
	}
	stage := dto.Action == "stage"
	sourceSettled := false
	if stage && archiveReady && !dto.Active {
		sourceSettled, err = orphanSourceSettled(q, progress, dto.ID)
		if err != nil {
			return dto, err
		}
	}
	rows, err := scanRows(q, `SELECT i.hash,i.bytes,o.outcome,o.location FROM recording_orphan_operation_items i
		LEFT JOIN recording_orphan_outcomes o ON o.operation_id=i.operation_id AND o.hash=i.hash
		WHERE i.operation_id=? ORDER BY i.ordinal`, dto.ID)
	if err != nil {
		return dto, err
	}
	for _, row := range rows {
		item := orphanOperationItem{Hash: scanText(row, "hash"), Bytes: int64(api.Number(row["bytes"].JS())),
			Outcome: scanText(row, "outcome"), Location: scanText(row, "location")}
		if !slices.Contains([]string{"pending", "staged", "returned", "matching", "not-moved", "conflict", "unknown", "missing"}, item.Outcome) {
			item.Outcome = "unknown"
		}
		if !slices.Contains([]string{"published", "private", "both", "missing", "unknown"}, item.Location) {
			item.Location = "unknown"
		}
		if stage {
			removed, holds, err := orphanRemovalFacts(q, dto.ID, item.Hash)
			if err != nil {
				return dto, err
			}
			item.Removed = removed
			if sourceSettled && !holds && (item.Outcome == "staged" || item.Outcome == "unknown") &&
				(item.Location == "private" || item.Location == "both") {
				blocked, err := orphanRecoveryBlocked(q, dto.ID, item.Hash)
				if err != nil {
					return dto, err
				}
				item.Recoverable = !blocked
			}
		}
		dto.Counts.include(stage, item)
		dto.Items = append(dto.Items, item)
		dto.CanRecover = dto.CanRecover || item.Recoverable
	}
	return dto, nil
}

func (c *recordingCleanup) orphanOperations(r *api.Request) (api.Response, error) {
	id := r.Param("operation")
	if id != "" && !fileeffects.ValidID(id) {
		return api.Response{}, api.Fail(http.StatusNotFound, "Unknown orphan media endpoint.")
	}
	var response any
	err := r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		base := "SELECT * FROM recording_orphan_operations"
		var rows []media.Row
		present, err := cleanupHas(s, "recording_orphan_operations")
		if err != nil {
			return err
		}
		if present {
			if id == "" {
				rows, err = scanRows(s, base+" ORDER BY created_at DESC,id DESC LIMIT 21")
			} else {
				rows, err = scanRows(s, base+" WHERE id=?", id)
			}
			if err != nil {
				return err
			}
		}
		if id != "" && len(rows) == 0 {
			return api.Fail(http.StatusNotFound, "This operation is unavailable.")
		}
		page := orphanOperationsView{Operations: []orphanOperationView{}, More: len(rows) > 20}
		if len(rows) > 0 {
			reconcile, err := c.orphanReconcileStatus(s)
			if err != nil {
				return err
			}
			reasons, err := c.orphanArchiveReasons(s, reconcile)
			if err != nil {
				return err
			}
			for _, row := range rows[:min(20, len(rows))] {
				view, err := c.orphanOperationView(s, row, len(reasons) == 0)
				if err != nil {
					return err
				}
				page.Operations = append(page.Operations, view)
			}
		}
		response = page
		if id != "" {
			response = page.Operations[0]
		}
		return nil
	})
	return api.JSON(response), err
}
