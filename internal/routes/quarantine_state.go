package routes

import (
	"slices"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/librarycleanup"
	"lantern/internal/media"
)

var quarantineOperationMessages = map[string]string{
	"claimed":     "Prepared; no file has moved yet.",
	"moving":      "Moving the reviewed files now.",
	"quarantined": "The reviewed files are retained in private recovery storage.",
	"recovered":   "The retained files are back at their exact original locations.",
	"purged":      "The reviewed retained files were permanently deleted.",
	"not-moved":   "Nothing was moved. Existing files are unchanged.",
	"partial":     "Only some reviewed files moved. Every file was preserved where it was observed; nothing was rolled back.",
	"conflict":    "A location was occupied. Nothing was replaced; existing files are preserved.",
	"unknown":     "Lantern could not confirm where every file is now. They stay unavailable and protected until reconciliation.",
	"interrupted": "This operation was interrupted. Review reconciliation for this library.",
}

type quarantineConfirmation struct {
	done chan struct{}
	op   string
	err  error
}

func (c *libraryCleanup) acquireLibrary(id string) (func(), error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.libraries[id] {
		return nil, api.Fail(409, "Another recovery action for this library is in progress. Check its status first.")
	}
	if c.libraries == nil {
		c.libraries = make(map[string]bool)
	}
	c.libraries[id] = true
	return func() {
		c.mu.Lock()
		delete(c.libraries, id)
		c.mu.Unlock()
	}, nil
}

func (c *libraryCleanup) executing(library, operation string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if operation != "" {
		return c.operations[operation]
	}
	return c.libraries[library]
}

func (c *libraryCleanup) markOperation(id string) func() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.operations == nil {
		c.operations = make(map[string]bool)
	}
	c.operations[id] = true
	return func() {
		c.mu.Lock()
		delete(c.operations, id)
		c.mu.Unlock()
	}
}

func (c *libraryCleanup) beginConfirmation(id string) (*quarantineConfirmation, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if current := c.confirmations[id]; current != nil {
		return current, false
	}
	if c.confirmations == nil {
		c.confirmations = make(map[string]*quarantineConfirmation)
	}
	result := &quarantineConfirmation{done: make(chan struct{})}
	c.confirmations[id] = result
	return result, true
}

func (c *libraryCleanup) endConfirmation(id string, result *quarantineConfirmation) {
	c.mu.Lock()
	defer c.mu.Unlock()
	close(result.done)
	delete(c.confirmations, id)
}

func (c *libraryCleanup) quarantineReconcileReasons(q recordingQueries, library, configuration string) ([]string, error) {
	reasons := []string{}
	row, err := quarantineJournalRow(q, library)
	if err != nil {
		return nil, err
	}
	if row != nil {
		nonce, err := quarantineSetting(q, "media_lifecycle_restored")
		if err != nil {
			return nil, err
		}
		if scanText(row, "restore_token") != nonce {
			reasons = append(reasons, "restored-database")
		}
		if configuration != "" && scanText(row, "configuration") != configuration {
			reasons = append(reasons, "configuration-changed")
		}
	}
	unfinished, err := scanRows(q, "SELECT id FROM media_quarantine_operations WHERE library_id=? AND state IN ('claimed','moving','interrupted')", library)
	if err != nil {
		return nil, err
	}
	for _, operation := range unfinished {
		if !c.executing(library, scanText(operation, "id")) {
			reasons = append(reasons, "unfinished-operation")
			break
		}
	}
	return reasons, nil
}

func (c *libraryCleanup) requireReconciled(q recordingQueries, config librarycleanup.Configuration, head *librarycleanup.Head) error {
	reasons, err := c.quarantineReconcileReasons(q, config.LibraryID, config.Identity)
	if err != nil {
		return err
	}
	if len(reasons) != 0 {
		return api.Fail(409, quarantineReconcileFirst)
	}
	if head != nil {
		row, err := quarantineJournalRow(q, config.LibraryID)
		if err != nil {
			return err
		}
		if *head != quarantineWitness(row) {
			return api.Fail(409, quarantineReconcileFirst)
		}
	}
	return nil
}

func quarantineAudit(w *api.Writing, operation, profile, kind string, details any) error {
	raw, err := jsjson.Marshal(details)
	if err != nil {
		return err
	}
	_, err = w.Exec("INSERT INTO media_quarantine_audit VALUES (?,?,?,?,?,?)", newID(), operation, profile, kind, string(raw), w.Now())
	return err
}

func quarantineAvailability(w *api.Writing, id, state, operation string) error {
	if _, err := w.Exec(`INSERT INTO media_file_availability VALUES (?,?,?,?) ON CONFLICT(file_id) DO UPDATE SET
		state=excluded.state,operation_id=excluded.operation_id,updated_at=excluded.updated_at`, id, state, operation, w.Now()); err != nil {
		return err
	}
	_, err := w.Exec("UPDATE files SET present=? WHERE id=?", flag(state == "available"), id)
	return err
}

func persistQuarantineWitness(w *api.Writing, library string, head librarycleanup.Head) error {
	_, err := w.Exec("UPDATE media_quarantine_journals SET sequence=?,hash=?,updated_at=? WHERE library_id=?", head.Sequence, head.Hash, w.Now(), library)
	return err
}

type quarantineEntryResult struct {
	Slot   string `json:"slot"`
	FileID string `json:"fileId"`
	Place  string `json:"place"`
}

type quarantineResult struct {
	Entries  []quarantineEntryResult `json:"entries"`
	Files    map[string]string       `json:"files"`
	Unmapped bool                    `json:"unmapped"`
}

type quarantineOutcome struct {
	State  string
	Result quarantineResult
}

func quarantineLocations(all []librarycleanup.Entry, observed []librarycleanup.Observation) []quarantineEntryResult {
	entries := make([]quarantineEntryResult, 0, len(all))
	for i, entry := range all {
		place := "unknown"
		if i < len(observed) && observed[i].Slot == entry.Slot {
			place = quarantinePlace(observed[i])
		}
		entries = append(entries, quarantineEntryResult{entry.Slot, entry.FileID, place})
	}
	return entries
}

func quarantineFileStates(ids []string, entries []quarantineEntryResult) map[string]string {
	states := make(map[string]string, len(ids))
	for _, id := range ids {
		var original, staged, total, unknown int
		for _, entry := range entries {
			if entry.FileID != id {
				continue
			}
			total++
			switch entry.Place {
			case "original":
				original++
			case "staged":
				staged++
			default:
				unknown++
			}
		}
		switch {
		case unknown > 0:
			states[id] = "unknown"
		case total == original:
			states[id] = "available"
		case total == staged:
			states[id] = "quarantined"
		default:
			states[id] = "partial"
		}
	}
	return states
}

func classifyQuarantine(snapshot quarantineSnapshot, all []librarycleanup.Entry, observed []librarycleanup.Observation, uncertain, occupied bool) quarantineOutcome {
	entries := quarantineLocations(all, observed)
	if len(observed) != len(all) {
		return quarantineOutcome{"unknown", quarantineResult{Entries: entries}}
	}
	files := quarantineFileStates(snapshot.FileIDs, entries)
	unknown := uncertain || slices.ContainsFunc(entries, func(entry quarantineEntryResult) bool { return entry.Place == "unknown" })
	if unknown {
		for id, state := range files {
			if state == "available" {
				files[id] = "unknown"
			}
		}
	}
	result := quarantineResult{Entries: entries, Files: files}
	if unknown {
		return quarantineOutcome{"unknown", result}
	}
	allOriginal := !slices.ContainsFunc(entries, func(entry quarantineEntryResult) bool { return entry.Place != "original" })
	allStaged := !slices.ContainsFunc(entries, func(entry quarantineEntryResult) bool { return entry.Place != "staged" })
	state := "partial"
	if snapshot.Action == "quarantine" {
		if allStaged {
			state = "quarantined"
		} else if allOriginal {
			state = "not-moved"
		}
	} else if allOriginal {
		state = "recovered"
	} else if !slices.ContainsFunc(entries, func(entry quarantineEntryResult) bool {
		return entry.Place == "original" && slices.ContainsFunc(snapshot.Entries, func(intended librarycleanup.Entry) bool { return intended.Slot == entry.Slot })
	}) {
		state = "not-moved"
	}
	if state == "not-moved" && occupied {
		state = "conflict"
	}
	return quarantineOutcome{state, result}
}

func quarantineResultJSON(result quarantineResult, fileIDs []string) ([]byte, error) {
	value := jsjson.NewObject()
	if result.Entries != nil {
		value.Set("entries", result.Entries)
	}
	if result.Files != nil {
		files := jsjson.NewObject()
		for _, id := range fileIDs {
			files.Set(id, result.Files[id])
		}
		value.Set("files", files)
	}
	if result.Unmapped {
		value.Set("unmapped", true)
	}
	return jsjson.Marshal(value)
}

func quarantineNeedsReview(q recordingQueries, row media.Row) (bool, error) {
	state := scanText(row, "state")
	if state != "unknown" {
		return state == "claimed" || state == "moving" || state == "interrupted", nil
	}
	snapshot, err := decodeQuarantineSnapshot(row)
	if err != nil {
		return false, err
	}
	if snapshot.Unmapped || len(snapshot.FileIDs) == 0 {
		return true, nil
	}
	for _, id := range snapshot.FileIDs {
		current, err := firstRow(q, `SELECT a.operation_id,o.epoch FROM media_file_availability a
			LEFT JOIN media_quarantine_operations o ON o.id=a.operation_id WHERE a.file_id=?`, id)
		if err != nil {
			return false, err
		}
		if current == nil || scanText(current, "operation_id") == scanText(row, "id") ||
			current["epoch"].IsNull() || scanInt(current, "epoch") < scanInt(row, "epoch") {
			return true, nil
		}
	}
	return false, nil
}
