package routes

import (
	"fmt"
	"slices"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/recordingcleanup"
)

type returnObservation struct {
	Owner    string `json:"owner"`
	Item     string `json:"item"`
	Observed string `json:"observed"`
}

type returnSettlement struct {
	ID       string              `json:"id"`
	Items    []returnObservation `json:"items"`
	Complete bool                `json:"complete"`
}

type returnAdoptedItem struct {
	recordingcleanup.ReturnItem
	Bytes    int64  `json:"bytes"`
	Observed string `json:"observed"`
}

type returnAdoption struct {
	ID         string              `json:"id"`
	Root       string              `json:"root"`
	Chain      []string            `json:"chain"`
	Recordings []string            `json:"recordings"`
	Items      []returnAdoptedItem `json:"items"`
	Complete   bool                `json:"complete"`
}

type returnReconcileSnapshot struct {
	Settle []returnSettlement `json:"settle"`
	Adopt  []returnAdoption   `json:"adopt"`
}

func observedReturnItem(archive *recordingcleanup.Archive, item recordingcleanup.ReturnItem) string {
	switch outcome := archive.ObserveReturn(item.JournalItem); outcome {
	case "returned":
		if item.Action == "in-place" {
			return "in-place"
		}
		return "returned"
	case "occupied":
		if returnPublishedMatches(archive, item.Hash, nil) {
			return "matching"
		}
		return "conflict"
	default:
		return outcome
	}
}

func returnRequiredComplete(q recordingQueries, archive *recordingcleanup.Archive, recordings []string) (bool, error) {
	seen := map[string]bool{}
	for _, id := range recordings {
		hashes, valid, err := returnFragmentHashes(q, id)
		if err != nil || !valid {
			return false, err
		}
		for _, hash := range hashes {
			if seen[hash] {
				continue
			}
			identity, err := archive.PublishedIdentity(hash)
			if err != nil || identity == nil {
				return false, nil
			}
			seen[hash] = true
		}
	}
	return true, nil
}

func observeReturnSettlement(q recordingQueries, archive *recordingcleanup.Archive, id string) (returnSettlement, error) {
	out := returnSettlement{ID: id, Items: []returnObservation{}, Complete: true}
	rows, err := purgeReturnItems(q, id)
	if err != nil {
		return out, err
	}
	for _, row := range rows {
		outcome := scanText(row, "outcome")
		if outcome == "pending" {
			item, valid := purgePrivateItem(row, "item_id")
			outcome = "unknown"
			if valid {
				outcome = observedReturnItem(archive, recordingcleanup.ReturnItem{JournalItem: item, Action: scanText(row, "action")})
			}
			out.Items = append(out.Items, returnObservation{scanText(row, "owner"), scanText(row, "item_id"), outcome})
		}
		out.Complete = out.Complete && slices.Contains([]string{"returned", "matching", "in-place"}, outcome)
	}
	if !out.Complete {
		return out, nil
	}
	recordings, err := purgeReturnRecordings(q, id)
	if err != nil {
		return out, err
	}
	ids := make([]string, 0, len(recordings))
	for _, row := range recordings {
		ids = append(ids, scanText(row, "recording_id"))
	}
	out.Complete, err = returnRequiredComplete(q, archive, ids)
	return out, err
}

func (c *recordingCleanup) observeReturnReconciliation(q recordingQueries, archive *recordingcleanup.Archive, journals []*recordingcleanup.JournalState) (returnReconcileSnapshot, error) {
	out := returnReconcileSnapshot{Settle: []returnSettlement{}, Adopt: []returnAdoption{}}
	exists, err := cleanupHas(q, "recording_purge_return_progress")
	if err != nil {
		return out, err
	}
	if exists {
		rows, err := scanRows(q, "SELECT return_id FROM recording_purge_return_progress WHERE state IN ('running','interrupted') ORDER BY return_id")
		if err != nil {
			return out, err
		}
		for _, row := range rows {
			id := scanText(row, "return_id")
			if c.activePurge(id) {
				continue
			}
			settle, err := observeReturnSettlement(q, archive, id)
			if err != nil {
				return out, err
			}
			out.Settle = append(out.Settle, settle)
		}
	}
	slices.SortFunc(journals, purgeJournalOrder)
	for _, journal := range journals {
		known, err := purgeReturnRow(q, journal.Operation)
		if err != nil {
			return out, err
		}
		if known != nil {
			continue
		}
		begin := journal.Begin.(*recordingcleanup.ReturnBegin)
		adopt := returnAdoption{journal.Operation, begin.Root, begin.Chain, begin.Recordings, []returnAdoptedItem{}, true}
		for _, key := range journal.ReturnOrder {
			item := journal.ReturnItems[key]
			outcome := observedReturnItem(archive, item)
			bytes, _ := archive.SlotBytes(item.JournalItem)
			adopt.Items = append(adopt.Items, returnAdoptedItem{item, bytes, outcome})
			adopt.Complete = adopt.Complete && (outcome == "returned" || outcome == "matching")
		}
		if adopt.Complete {
			for _, recording := range adopt.Recordings {
				present, err := cleanupExists(q, "SELECT 1 FROM dvr_recordings WHERE id=?", recording)
				if err != nil {
					return out, err
				}
				adopt.Complete = adopt.Complete && present
			}
		}
		if adopt.Complete {
			adopt.Complete, err = returnRequiredComplete(q, archive, adopt.Recordings)
			if err != nil {
				return out, err
			}
		}
		out.Adopt = append(out.Adopt, adopt)
	}
	return out, nil
}

func (s returnReconcileSnapshot) findings() []string {
	findings := []string{}
	for _, adopt := range s.Adopt {
		var returned int
		for _, item := range adopt.Items {
			if item.Observed == "returned" {
				returned++
			}
		}
		if adopt.Complete {
			findings = append(findings, fmt.Sprintf("An earlier return this database does not know put back %d media item%s; the recordings return to their earlier state.", returned, purgePlural(returned)))
		} else {
			findings = append(findings, fmt.Sprintf("An earlier return this database does not know is incomplete (%d media item%s put back); the recordings stay unavailable.", returned, purgePlural(returned)))
		}
	}
	for _, settle := range s.Settle {
		if settle.Complete {
			findings = append(findings, "An interrupted return is complete; the recordings return to their earlier hidden state.")
		} else {
			findings = append(findings, "An interrupted return is incomplete; the recordings stay unavailable and the rest stays private.")
		}
	}
	return findings
}

func applyReturnReconciliation(w *api.Writing, review string, snapshot returnReconcileSnapshot) error {
	if err := purgeReturnVersion(w); err != nil {
		return err
	}
	for _, adopt := range snapshot.Adopt {
		if err := adoptPurgeReturn(w, review, adopt); err != nil {
			return err
		}
		if err := settlePurgeReturn(w, returnSettlement{ID: adopt.ID, Complete: adopt.Complete}, w.Profile.ID, w.Profile.AccountID); err != nil {
			return err
		}
	}
	for _, settle := range snapshot.Settle {
		if err := settlePurgeReturn(w, settle, w.Profile.ID, w.Profile.AccountID); err != nil {
			return err
		}
	}
	return nil
}

func adoptPurgeReturn(w *api.Writing, review string, adopt returnAdoption) error {
	chain, err := jsjson.Marshal(adopt.Chain)
	if err != nil {
		return err
	}
	if _, err := w.Exec("INSERT INTO recording_purge_returns VALUES (?,'adopted',?,?,?,?,?,?,?)", adopt.ID, review, adopt.Root, string(chain),
		w.Profile.ID, w.Profile.AccountID, "Recorded from the archive (return).", w.Now()); err != nil {
		return err
	}
	if _, err := w.Exec("INSERT INTO recording_purge_return_progress VALUES (?,'interrupted',?)", adopt.ID, w.Now()); err != nil {
		return err
	}
	for i, recording := range adopt.Recordings {
		prior, err := firstRow(w, "SELECT prior_state,prior_operation_id FROM recording_purge_operation_items WHERE operation_id=? AND recording_id=?", adopt.Root, recording)
		if err != nil {
			return err
		}
		if _, err := w.Exec("INSERT INTO recording_purge_return_recordings VALUES (?,?,?,NULL,?,?)", adopt.ID, i, recording, prior["prior_state"].JS(), prior["prior_operation_id"].JS()); err != nil {
			return err
		}
		if err := returnAudit(w, "return-adopted", adopt.ID, recording, w.Profile.ID, w.Profile.AccountID, nil); err != nil {
			return err
		}
	}
	for i, item := range adopt.Items {
		if err := insertReturnItem(w, adopt.ID, i, item.ReturnItem, item.Bytes, item.Observed); err != nil {
			return err
		}
	}
	return nil
}

func settlePurgeReturn(w purgeWriter, settle returnSettlement, actor, account any) error {
	row, err := firstRow(w, "SELECT state FROM recording_purge_return_progress WHERE return_id=?", settle.ID)
	if err != nil || !slices.Contains([]string{"running", "interrupted"}, scanText(row, "state")) {
		return err
	}
	for _, item := range settle.Items {
		if _, err := w.Exec(`UPDATE recording_purge_return_items SET outcome=?,updated_at=?
			WHERE return_id=? AND owner=? AND item_id=? AND outcome='pending'`, item.Observed, w.Now(), settle.ID, item.Owner, item.Item); err != nil {
			return err
		}
	}
	unknown, err := cleanupExists(w, "SELECT 1 FROM recording_purge_return_items WHERE return_id=? AND outcome='unknown' LIMIT 1", settle.ID)
	if err != nil {
		return err
	}
	state := "not-returned"
	if unknown {
		state = "unknown"
	} else if settle.Complete {
		decision, err := purgeReturnRow(w, settle.ID)
		if err != nil {
			return err
		}
		projected, err := projectPurgeReturn(w, settle.ID, scanText(decision, "operation_id"))
		if err != nil {
			return err
		}
		if projected {
			state = "returned"
		}
	}
	if _, err := w.Exec("UPDATE recording_purge_return_progress SET state=?,updated_at=? WHERE return_id=?", state, w.Now(), settle.ID); err != nil {
		return err
	}
	return returnAudit(w, "return-settled", settle.ID, nil, actor, account, state)
}

type returnProjection struct {
	recording string
	state     string
	operation any
	revision  int64
	freshHide bool
}

func projectPurgeReturn(w purgeWriter, id, root string) (bool, error) {
	members, err := purgeReturnRecordings(w, id)
	if err != nil {
		return false, err
	}
	plan := make([]returnProjection, 0, len(members))
	for _, row := range members {
		recording := scanText(row, "recording_id")
		current, err := purgeAvailability(w, recording)
		if err != nil {
			return false, err
		}
		revision := row["purged_revision"].JS()
		if current.State != "purged" || current.Operation != root {
			if revision != nil {
				return false, nil
			}
			continue
		}
		if revision != nil && float64(current.Revision) != revision {
			return false, nil
		}
		prior, err := firstRow(w, "SELECT prior_state,prior_operation_id FROM recording_purge_operation_items WHERE operation_id=? AND recording_id=?", root, recording)
		if err != nil || prior == nil {
			return false, err
		}
		project := returnProjection{recording: recording, revision: current.Revision}
		switch scanText(prior, "prior_state") {
		case "hidden":
			own, err := lifecycleOwnHide(w, prior["prior_operation_id"].JS())
			if err != nil || !own {
				return false, err
			}
			project.state, project.operation = "hidden", prior["prior_operation_id"].JS()
		case "available":
			if revision == nil {
				project.state, project.operation = "available", id
			} else {
				op, err := purgeOperationRow(w, root)
				if err != nil || scanText(op, "action") != "adopted" {
					return false, err
				}
				project.state, project.operation, project.freshHide = "hidden", id, true
			}
		default:
			return false, nil
		}
		plan = append(plan, project)
	}
	ordinal := 0
	for _, item := range plan {
		if !item.freshHide {
			continue
		}
		decision, err := purgeReturnRow(w, id)
		if err != nil {
			return false, err
		}
		profile, account := decision["profile_id"].JS(), decision["account_id"].JS()
		if ordinal == 0 {
			if _, err := w.Exec(`INSERT INTO recording_lifecycle_operations VALUES (?,'hide',?,NULL,?,?,?,?)`, id, "return:"+id, profile, account,
				"Kept media returned after a pre-hide backup restore; recover separately.", w.Now()); err != nil {
				return false, err
			}
		}
		if _, err := w.Exec(`INSERT INTO recording_lifecycle_operation_items VALUES (?,?,?,'purged',?,?,'hidden',?)`,
			id, ordinal, item.recording, root, item.revision, item.revision+1); err != nil {
			return false, err
		}
		if _, err := w.Exec(`INSERT INTO recording_lifecycle_audit VALUES (?,?,'returned-hidden',?,?,?,?,'hidden',?)`,
			newID(), w.Now(), id, item.recording, profile, account, item.revision+1); err != nil {
			return false, err
		}
		ordinal++
	}
	for _, item := range plan {
		result, err := w.Exec(`UPDATE dvr_recording_media SET state=?,operation_id=?,revision=?,updated_at=?
			WHERE recording_id=? AND state='purged' AND operation_id=? AND revision=?`,
			item.state, item.operation, item.revision+1, w.Now(), item.recording, root, item.revision)
		if err != nil {
			return false, err
		}
		n, err := result.RowsAffected()
		if err != nil {
			return false, err
		}
		if n != 1 {
			return false, api.Fail(409, "A recording changed while its media was returned.")
		}
	}
	return true, nil
}
