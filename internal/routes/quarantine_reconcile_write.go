package routes

import (
	"encoding/json"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

var quarantineReconciledMessages = map[string]string{
	"quarantined": "Reconciled: the reviewed files are retained in private recovery storage.",
	"recovered":   "Reconciled: the retained files are at their exact original locations.",
	"not-moved":   "Reconciled: nothing was moved by this operation.",
	"partial":     "Reconciled: only some files moved. Every file was preserved where it was observed.",
	"unknown":     "Reconciled as unknown: these files stay unavailable and protected. Existing evidence is preserved.",
}

type quarantineReconcileReviewItem struct {
	OperationID  string           `json:"operationId"`
	Action       string           `json:"action"`
	Recorded     *string          `json:"recorded"`
	Observed     string           `json:"observed"`
	Files        []quarantineFile `json:"files"`
	Mapped       bool             `json:"mapped"`
	RetiresOwner bool             `json:"retiresOwner"`
}

type quarantineReconcileReview struct {
	ID          string                          `json:"id"`
	LibraryID   string                          `json:"libraryId"`
	Digest      string                          `json:"digest"`
	ExpiresAt   int64                           `json:"expiresAt"`
	Reasons     []string                        `json:"reasons"`
	Items       []quarantineReconcileReviewItem `json:"items"`
	Explanation string                          `json:"explanation"`
}

func (c *libraryCleanup) previewQuarantineReconcile(r *api.Request, input any) (api.Response, error) {
	obj, ok := input.(*jsjson.Object)
	if !ok || obj.Len() != 1 {
		return api.Response{}, api.Fail(400, quarantineReviewFields)
	}
	library, ok := cleanupField(obj, "libraryId").(string)
	if !ok || !quarantineLibraryID.MatchString(library) {
		return api.Response{}, api.Fail(400, quarantineReviewFields)
	}
	release, err := c.acquireLibrary(library)
	if err != nil {
		return api.Response{}, err
	}
	defer release()
	config, err := c.quarantineConfig(library)
	if err != nil {
		return api.Response{}, err
	}
	journal, err := c.readJournal(r, config)
	if err != nil {
		return api.Response{}, err
	}
	defer journal.Close()
	snapshot, err := c.surveyQuarantine(r, config, journal)
	if err != nil {
		return api.Response{}, err
	}
	view := quarantineReconcileReview{LibraryID: library, Reasons: snapshot.Reasons, Items: []quarantineReconcileReviewItem{},
		Explanation: quarantineReconcileExplanation}
	for _, item := range snapshot.Items {
		view.Items = append(view.Items, quarantineReconcileReviewItem{item.OperationID, item.Action, item.Recorded, item.State, item.Files, item.Mapped, item.Retire != nil})
	}
	err = r.Write(func(w *api.Writing) error {
		if err := libraryLifecycleAdmin(&w.Scope); err != nil {
			return err
		}
		row, err := quarantineJournalRow(w, library)
		if err != nil {
			return err
		}
		if quarantineWitness(row) != snapshot.Witness {
			return api.Fail(409, "Recovery evidence changed during review. Review again.")
		}
		view.ID, view.Digest, view.ExpiresAt, err = putQuarantinePreview(w, "reconcile", "", snapshot.wire())
		return err
	})
	return purgeResponse(201, view, err)
}

func quarantineReconcileReceipt(snapshot quarantineReconcileSnapshot, replay bool) api.Response {
	type itemState struct {
		OperationID string `json:"operationId"`
		State       string `json:"state"`
	}
	items := make([]itemState, 0, len(snapshot.Items))
	for _, item := range snapshot.Items {
		items = append(items, itemState{item.OperationID, item.State})
	}
	return private(struct {
		LibraryID string      `json:"libraryId"`
		Replayed  bool        `json:"replayed"`
		Items     []itemState `json:"items"`
	}{snapshot.LibraryID, replay, items}, 200)
}

func (c *libraryCleanup) confirmQuarantineReconcile(r *api.Request, id, digest string) (api.Response, error) {
	var reviewed quarantineReconcileSnapshot
	var raw string
	replay := false
	err := r.Read(func(s *api.Scope) error {
		if err := libraryLifecycleAdmin(s); err != nil {
			return err
		}
		row, err := quarantinePreviewRow(s, id, "reconcile")
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(404, "This review is unavailable.")
		}
		if scanText(row, "digest") != digest {
			return api.Fail(409, "This review changed. Review again.")
		}
		raw = scanText(row, "snapshot")
		if json.Unmarshal([]byte(raw), &reviewed) != nil {
			return api.Fail(503, "Library recovery evidence is unreadable. Existing media and evidence are preserved.")
		}
		replay = !row["confirmed_at"].IsNull()
		if !replay && api.Number(row["expires_at"].JS()) <= float64(s.Now()) {
			return api.Fail(409, "This review expired. Review again.")
		}
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	if replay {
		return quarantineReconcileReceipt(reviewed, true), nil
	}
	release, err := c.acquireLibrary(reviewed.LibraryID)
	if err != nil {
		return api.Response{}, err
	}
	defer release()
	config, err := c.quarantineConfig(reviewed.LibraryID)
	if err != nil {
		return api.Response{}, err
	}
	if config.Identity != reviewed.Configuration {
		return api.Response{}, api.Fail(409, "Library configuration changed. Review again.")
	}
	journal, err := c.readJournal(r, config)
	if err != nil {
		return api.Response{}, err
	}
	defer journal.Close()
	current, err := c.surveyQuarantine(r, config, journal)
	if err != nil {
		return api.Response{}, err
	}
	encoded, err := jsjson.Marshal(current.wire())
	if err != nil {
		return api.Response{}, err
	}
	if string(encoded) != raw {
		return api.Response{}, api.Fail(409, "Recovery evidence changed after this review. Review again.")
	}
	scopes := map[quarantineScope]bool{}
	for _, item := range current.Items {
		for _, scope := range item.Scope {
			scopes[scope] = true
		}
	}
	if len(scopes) > 64 {
		return api.Response{}, api.Fail(413, "Too many files for one reconciliation. Existing files are preserved.")
	}
	err = r.Write(func(w *api.Writing) error {
		if err := checkQuarantineReconcile(w, id, digest, current); err != nil {
			return err
		}
		for _, item := range current.Items {
			if err := retireQuarantineOwner(w, item); err != nil {
				return err
			}
		}
		for scope := range scopes {
			conflict, err := w.ClaimConflict("lifecycle", scope.semantic())
			if err != nil {
				return err
			}
			if conflict {
				return api.Fail(409, "This media has a conflicting operation or unresolved protection. Try again after it finishes.")
			}
		}
		return applyQuarantineReconcile(w, id, current)
	})
	if err != nil {
		return api.Response{}, err
	}
	if err := journal.AcceptReconciledHead(current.Head, func() error { return r.Read(libraryLifecycleAdmin) }); err != nil {
		return api.Response{}, err
	}
	return quarantineReconcileReceipt(current, false), nil
}

func checkQuarantineReconcile(w *api.Writing, id, digest string, view quarantineReconcileSnapshot) error {
	if err := libraryLifecycleAdmin(&w.Scope); err != nil {
		return err
	}
	row, err := quarantinePreviewRow(&w.Scope, id, "reconcile")
	if err != nil {
		return err
	}
	if row == nil || !row["confirmed_at"].IsNull() || scanText(row, "digest") != digest || api.Number(row["expires_at"].JS()) <= float64(w.Now()) {
		return api.Fail(409, "This review changed or expired. Review again.")
	}
	witness, err := quarantineJournalRow(w, view.LibraryID)
	if err != nil {
		return err
	}
	if quarantineWitness(witness) != view.Witness {
		return api.Fail(409, "Recovery evidence changed after this review. Review again.")
	}
	restore, err := quarantineSetting(w, "media_lifecycle_restored")
	if err != nil {
		return err
	}
	if restore != view.Nonce {
		return api.Fail(409, "The database was restored again. Review again.")
	}
	for _, item := range view.Items {
		op, err := quarantineOperationRow(w, item.OperationID)
		if err != nil {
			return err
		}
		if (op == nil) != (item.Recorded == nil) || op != nil && scanText(op, "state") != *item.Recorded {
			return api.Fail(409, "An operation changed. Review again.")
		}
	}
	return nil
}

func retireQuarantineOwner(w *api.Writing, item quarantineReconcileItem) error {
	previous := item.Retire
	if previous == nil {
		return nil
	}
	row, err := quarantineOperationRow(w, item.OperationID)
	if err != nil {
		return err
	}
	if row == nil || scanText(row, "claim_id") != previous.ID || scanText(row, "claim_owner") != previous.Owner {
		return api.Fail(409, "An old owner changed. Nothing was retired; review again.")
	}
	expected, err := decodeQuarantineSnapshot(row)
	if err != nil {
		return err
	}
	actual, err := oldQuarantineOwner(&w.Scope, row, expected.Scope)
	if err != nil || actual == nil || *actual != *previous {
		return api.Fail(409, "An old owner changed. Nothing was retired; review again.")
	}
	result, err := w.Exec("DELETE FROM media_claims WHERE id=? AND owner=? AND kind='lifecycle' AND lease_until<=?",
		actual.ID, actual.Owner, w.Now())
	if err != nil {
		return err
	}
	count, err := result.RowsAffected()
	if err == nil && count != 1 {
		err = api.Fail(409, "An old owner changed. Nothing was retired; review again.")
	}
	return err
}

func applyQuarantineReconcile(w *api.Writing, previewID string, snapshot quarantineReconcileSnapshot) error {
	for _, item := range snapshot.Items {
		if err := applyQuarantineReconcileItem(w, snapshot.LibraryID, item); err != nil {
			return err
		}
	}
	if _, err := w.Exec(`INSERT INTO media_quarantine_journals VALUES (?,?,?,?,?,?) ON CONFLICT(library_id) DO UPDATE SET
		configuration=excluded.configuration,sequence=excluded.sequence,hash=excluded.hash,
		updated_at=excluded.updated_at,restore_token=excluded.restore_token`,
		snapshot.LibraryID, snapshot.Configuration, snapshot.Head.Sequence, snapshot.Head.Hash, w.Now(), snapshot.Nonce); err != nil {
		return err
	}
	value, err := quarantineSetting(w, "media_lifecycle_epoch")
	if err != nil {
		return err
	}
	epoch, err := strconv.ParseInt(value, 10, 64)
	if err != nil {
		return err
	}
	if epoch < snapshot.Epoch {
		if _, err := w.Exec("UPDATE settings SET value=? WHERE key='media_lifecycle_epoch'", strconv.FormatInt(snapshot.Epoch, 10)); err != nil {
			return err
		}
	}
	_, err = w.Exec("UPDATE media_quarantine_previews SET confirmed_at=?,operation_id=NULL WHERE id=?", w.Now(), previewID)
	return err
}

func applyQuarantineReconcileItem(w *api.Writing, library string, item quarantineReconcileItem) error {
	message := quarantineReconciledMessages[item.State]
	if item.Action == "purge" {
		message = "Reconciled: " + libraryPurgeMessages[item.State]
	}
	if message == "" {
		message = quarantineReconciledMessages["unknown"]
	}
	files := jsjson.NewObject()
	for _, id := range item.fileIDs {
		files.Set(id, item.FileStates[id])
	}
	result := jsjson.NewObject()
	result.Set("entries", item.Entries)
	result.Set("files", files)
	result.Set("reconciled", true)
	if item.Recorded == nil {
		result.Set("unmapped", !item.Mapped)
	}
	raw, err := jsjson.Marshal(result)
	if err != nil {
		return err
	}
	now := w.Now()
	if item.Recorded != nil {
		_, err = w.Exec("UPDATE media_quarantine_operations SET state=?,message=?,result=?,updated_at=? WHERE id=?",
			item.State, message, string(raw), now, item.OperationID)
	} else {
		evidence, err := jsjson.Marshal(item.Evidence)
		if err != nil {
			return err
		}
		if !item.Mapped {
			message = "Journal evidence the database cannot map exactly. Retained files stay protected."
		}
		if _, err := w.Exec(`INSERT INTO media_quarantine_operations (id,preview_id,profile_id,account_id,library_id,action,epoch,snapshot,state,message,claim_id,claim_owner,created_at,updated_at,result)
			VALUES (?,NULL,?,?,?,?,?,?,?,?,NULL,NULL,?,?,?)`,
			item.OperationID, w.Profile.ID, w.Profile.AccountID, library, item.Action, item.Epoch, string(evidence),
			item.State, message, item.At, now, string(raw)); err != nil {
			return err
		}
	}
	if err != nil {
		return err
	}
	if item.Mapped {
		if err := applyReconciledAvailability(w, item); err != nil {
			return err
		}
	}
	return quarantineAudit(w, item.OperationID, w.Profile.ID, "reconciled", struct {
		Recorded *string `json:"recorded"`
		State    string  `json:"state"`
		Retired  bool    `json:"retired"`
	}{item.Recorded, item.State, item.Retire != nil})
}

func applyReconciledAvailability(w *api.Writing, item quarantineReconcileItem) error {
	var past map[string]libraryPurgePrior
	if item.Action == "purge" && !item.InJournal {
		row, err := quarantineOperationRow(w, item.OperationID)
		if err != nil {
			return err
		}
		snapshot, err := decodeLibraryPurgeSnapshot(row)
		if err != nil {
			return err
		}
		past = snapshot.Prior
	}
	for _, id := range item.fileIDs {
		state := item.FileStates[id]
		row, err := firstRow(w, `SELECT f.id,a.operation_id,o.epoch FROM files f
			LEFT JOIN media_file_availability a ON a.file_id=f.id
			LEFT JOIN media_quarantine_operations o ON o.id=a.operation_id WHERE f.id=?`, id)
		if err != nil {
			return err
		}
		if row == nil || retainedByNewerOperation(row, item) {
			continue
		}
		operation := item.OperationID
		if prior, ok := past[id]; ok && state == prior.State && prior.OperationID != "" {
			operation = prior.OperationID
		}
		if err := quarantineAvailability(w, id, state, operation); err != nil {
			return err
		}
	}
	if item.Action == "purge" {
		for _, entry := range item.Entries {
			if entry.Place == "removed" {
				if err := writeLibraryPurgeTombstone(w, item.OperationID, entry); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

func retainedByNewerOperation(row media.Row, item quarantineReconcileItem) bool {
	owner := scanText(row, "operation_id")
	return owner != "" && owner != item.OperationID && (row["epoch"].IsNull() || int64(scanInt(row, "epoch")) >= item.Epoch)
}

func writeLibraryPurgeTombstone(w *api.Writing, operation string, entry quarantineEntryResult) error {
	kind := "caption"
	switch {
	case entry.Slot == "main":
		kind = "media"
	case strings.HasPrefix(entry.Slot, "alias-"):
		kind = "alias"
	}
	_, err := w.Exec("INSERT OR IGNORE INTO media_purge_tombstones VALUES (?,?,?,?,?)",
		operation, entry.Slot, entry.FileID, kind, w.Now())
	return err
}
