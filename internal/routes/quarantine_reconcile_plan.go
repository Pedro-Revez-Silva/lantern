package routes

import (
	"fmt"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/jsjson"
	"lantern/internal/librarycleanup"
	"lantern/internal/media"
)

const quarantineReconcileExplanation = "Record what is actually on disk for this library after an interrupted or restored operation. Nothing is moved, replayed or deleted. Retained files stay unavailable until a separate recovery review returns them."

type quarantineOldOwner struct {
	ID    string `json:"id"`
	Owner string `json:"owner"`
}

type quarantineReconcileItem struct {
	OperationID string                  `json:"operationId"`
	ItemID      *string                 `json:"itemId"`
	Action      string                  `json:"action"`
	Recorded    *string                 `json:"recorded"`
	InJournal   bool                    `json:"inJournal"`
	Epoch       int64                   `json:"epoch"`
	At          int64                   `json:"at"`
	Target      *librarycleanup.ItemKey `json:"target"`
	Observed    any                     `json:"observed"`
	State       string                  `json:"state"`
	Entries     []quarantineEntryResult `json:"entries"`
	Files       []quarantineFile        `json:"files"`
	FileStates  map[string]string       `json:"fileStates"`
	Mapped      bool                    `json:"mapped"`
	Scope       []quarantineScope       `json:"scope"`
	Retire      *quarantineOldOwner     `json:"retire"`
	Evidence    any                     `json:"evidence"`
	fileIDs     []string
}

type quarantineReconcileSnapshot struct {
	LibraryID     string                    `json:"libraryId"`
	Configuration string                    `json:"configuration"`
	Head          librarycleanup.Head       `json:"head"`
	Witness       librarycleanup.Head       `json:"witness"`
	Nonce         string                    `json:"nonce"`
	Reasons       []string                  `json:"reasons"`
	Epoch         int64                     `json:"epoch"`
	Items         []quarantineReconcileItem `json:"items"`
}

type quarantineMapping struct {
	ids   []string
	files []quarantineFile
}

func (item quarantineReconcileItem) wire() *jsjson.Object {
	states := jsjson.NewObject()
	for _, id := range item.fileIDs {
		states.Set(id, item.FileStates[id])
	}
	scopes := make([]*jsjson.Object, 0, len(item.Scope))
	for _, scope := range item.Scope {
		scopes = append(scopes, scope.wire())
	}
	out := jsjson.NewObject()
	for _, pair := range []struct {
		key   string
		value any
	}{
		{"operationId", item.OperationID}, {"itemId", item.ItemID}, {"action", item.Action},
		{"recorded", item.Recorded}, {"inJournal", item.InJournal}, {"epoch", item.Epoch},
		{"at", item.At}, {"target", item.Target}, {"observed", item.Observed}, {"state", item.State},
		{"entries", item.Entries}, {"files", item.Files}, {"fileStates", states}, {"mapped", item.Mapped},
		{"scope", scopes}, {"retire", item.Retire}, {"evidence", item.Evidence},
	} {
		out.Set(pair.key, pair.value)
	}
	return out
}

func (snapshot quarantineReconcileSnapshot) wire() *jsjson.Object {
	value := jsjson.NewObject()
	value.Set("libraryId", snapshot.LibraryID)
	value.Set("configuration", snapshot.Configuration)
	value.Set("head", snapshot.Head)
	value.Set("witness", snapshot.Witness)
	value.Set("nonce", snapshot.Nonce)
	value.Set("reasons", snapshot.Reasons)
	value.Set("epoch", snapshot.Epoch)
	items := make([]*jsjson.Object, 0, len(snapshot.Items))
	for _, item := range snapshot.Items {
		items = append(items, item.wire())
	}
	value.Set("items", items)
	return value
}

func quarantineClaimScope(q recordingQueries, id string) ([]quarantineScope, error) {
	rows, err := scanRows(q, "SELECT scope,target_id,library_id,device,inode FROM media_claim_resources WHERE claim_id=? ORDER BY ordinal", id)
	if err != nil {
		return nil, err
	}
	out := make([]quarantineScope, 0, len(rows))
	for _, row := range rows {
		out = append(out, quarantineScope{scanText(row, "scope"), scanText(row, "target_id"), scanText(row, "library_id"), scanText(row, "device"), scanText(row, "inode")})
	}
	return out, nil
}

func oldQuarantineOwner(s *api.Scope, operation media.Row, expected []quarantineScope) (*quarantineOldOwner, error) {
	id, owner := scanText(operation, "claim_id"), scanText(operation, "claim_owner")
	if id == "" || owner == "" {
		return nil, nil
	}
	claim, err := firstRow(s, "SELECT * FROM media_claims WHERE id=?", id)
	if err != nil || claim == nil {
		return nil, err
	}
	scope, err := quarantineClaimScope(s, id)
	if err != nil {
		return nil, err
	}
	if scanText(claim, "owner") != owner || scanText(claim, "kind") != "lifecycle" || !reflect.DeepEqual(scope, expected) {
		return nil, api.Fail(409, "An unrelated owner protects this operation. Nothing was retired or changed.")
	}
	if api.Number(claim["lease_until"].JS()) > float64(s.Now()) {
		return nil, api.Fail(409, "Another server process still renews this operation. Wait for it to finish; nothing was changed.")
	}
	return &quarantineOldOwner{id, owner}, nil
}

func proveQuarantineMapping(q recordingQueries, config librarycleanup.Configuration, entries []librarycleanup.Entry) (*quarantineMapping, error) {
	out := &quarantineMapping{ids: []string{}, files: []quarantineFile{}}
	for _, entry := range entries {
		path := filepath.Join(config.SourceRoot, entry.SourceRelative)
		if strings.HasPrefix(entry.Slot, "side-") {
			known, err := cleanupExists(q, "SELECT 1 FROM subtitles WHERE file_id=? AND path=?", entry.FileID, path)
			if err != nil || !known {
				return nil, err
			}
			continue
		}
		file, err := firstRow(q, "SELECT * FROM files WHERE id=? AND path=? AND library_id=? AND source='library'", entry.FileID, path, config.LibraryID)
		if err != nil || file == nil {
			return nil, err
		}
		observed, err := cleanupExists(q, "SELECT 1 FROM catalogued_file_identities WHERE file_id=? AND device=? AND inode=? LIMIT 1",
			entry.FileID, entry.Identity.Device, entry.Identity.Inode)
		if err != nil || !observed {
			return nil, err
		}
		aliases, captions := 0, 0
		for _, other := range entries {
			if strings.HasPrefix(other.Slot, "side-") {
				if other.FileID == entry.FileID {
					captions++
				}
			} else if other.Identity.Device == entry.Identity.Device && other.Identity.Inode == entry.Identity.Inode {
				aliases++
			}
		}
		facts, err := quarantineBindingFacts(q, file, api.Number(entry.Identity.Size), aliases, captions, false)
		if err != nil {
			if refusal, ok := err.(*api.Error); ok && (refusal.Status == 403 || refusal.Status == 409) {
				return nil, nil
			}
			return nil, err
		}
		out.ids = append(out.ids, entry.FileID)
		out.files = append(out.files, facts)
	}
	return out, nil
}

func mappedQuarantine(op media.Row) (*quarantineMapping, error) {
	if op == nil {
		return nil, nil
	}
	snapshot, err := decodeQuarantineSnapshot(op)
	if err != nil || snapshot.Unmapped {
		return nil, err
	}
	return &quarantineMapping{snapshot.FileIDs, snapshot.Files}, nil
}

func quarantineReconcileOutcome(action string, entries []librarycleanup.Entry, observed []librarycleanup.Observation, ids []string) quarantineOutcome {
	places := quarantineLocations(entries, observed)
	states := quarantineFileStates(ids, places)
	counts := map[string]int{}
	for _, entry := range places {
		counts[entry.Place]++
	}
	state := "partial"
	switch {
	case counts["unknown"] != 0:
		state = "unknown"
		for id, present := range states {
			if present == "available" {
				states[id] = "unknown"
			}
		}
	case counts["original"] == len(places) && action == "quarantine":
		state = "not-moved"
	case counts["original"] == len(places):
		state = "recovered"
	case counts["staged"] == len(places) && action == "quarantine":
		state = "quarantined"
	case counts["staged"] == len(places):
		state = "not-moved"
	}
	return quarantineOutcome{state, quarantineResult{Entries: places, Files: states}}
}

func adoptedQuarantineEvidence(config librarycleanup.Configuration, item quarantineReconcileItem, all []librarycleanup.Entry) *jsjson.Object {
	out := jsjson.NewObject()
	out.Set("action", item.Action)
	out.Set("libraryId", config.LibraryID)
	out.Set("configuration", config.Identity)
	out.Set("files", item.Files)
	out.Set("fileIds", item.fileIDs)
	entries := all
	if item.Action == "recover" {
		entries = []librarycleanup.Entry{}
	}
	out.Set("entries", entries)
	out.Set("itemId", *item.ItemID)
	scope := make([]*jsjson.Object, 0, len(item.Scope))
	for _, entry := range item.Scope {
		scope = append(scope, entry.wire())
	}
	out.Set("scope", scope)
	out.Set("prior", jsjson.NewObject())
	if item.Action == "recover" {
		out.Set("from", item.Target)
	}
	out.Set("note", "Recorded by reconciliation from journal evidence.")
	out.Set("reconciled", true)
	out.Set("unmapped", !item.Mapped)
	return out
}

func emptyReconcileItem() quarantineReconcileItem {
	return quarantineReconcileItem{State: "unknown", Entries: []quarantineEntryResult{}, Files: []quarantineFile{},
		Scope: []quarantineScope{}, FileStates: map[string]string{}, fileIDs: []string{}}
}

func (c *libraryCleanup) surveyJournalItem(s *api.Scope, config librarycleanup.Configuration, journal *librarycleanup.Journal, known librarycleanup.Item, ops map[string]media.Row,
	chains map[librarycleanup.ItemKey]librarycleanup.Item, mappings map[string]*quarantineMapping) (quarantineReconcileItem, error) {
	intent := known.Intent
	item := emptyReconcileItem()
	item.OperationID, item.ItemID, item.Action, item.InJournal, item.Epoch, item.At = intent.OperationID, &intent.ItemID, intent.Action, true, intent.Epoch, known.At
	target := intent.ItemKey
	if intent.Action != "quarantine" {
		target = intent.From
	}
	item.Target = &target
	all := chains[target].Intent.Entries
	op := ops[item.OperationID]
	if intent.Action == "purge" {
		return reconcilePurgeItem(s, config, journal, item, known, all, ops, chains, mappings)
	}
	var observed []librarycleanup.Observation
	var err error
	if len(all) > 0 {
		observed, err = journal.Observe(target, func() error { return nil })
		if err != nil {
			return item, err
		}
		item.Observed = observed
	}
	var mapping *quarantineMapping
	if op != nil {
		snapshot, err := decodeQuarantineSnapshot(op)
		if err != nil {
			return item, err
		}
		if snapshot.ItemID != "" && snapshot.ItemID != intent.ItemID || scanText(op, "action") != intent.Action ||
			int64(scanInt(op, "epoch")) != intent.Epoch ||
			(intent.Action == "quarantine" && !sameQuarantineEvidence(snapshot.Entries, all) && !snapshot.Unmapped) {
			return item, api.Fail(409, "Recovery evidence changed after this review. Review again.")
		}
		recorded := scanText(op, "state")
		item.Recorded = &recorded
		item.Retire, err = oldQuarantineOwner(s, op, snapshot.Scope)
		if err != nil {
			return item, err
		}
		if !snapshot.Unmapped {
			mapping = &quarantineMapping{snapshot.FileIDs, snapshot.Files}
		}
	} else if intent.Action == "quarantine" {
		mapping, err = proveQuarantineMapping(s, config, all)
		if err != nil {
			return item, err
		}
	} else {
		mapping, err = mappedQuarantine(ops[target.OperationID])
		if err != nil {
			return item, err
		}
		if mapping == nil {
			mapping = mappings[target.OperationID]
		}
	}
	if mapping != nil {
		mappings[intent.OperationID] = mapping
		item.Mapped, item.Files, item.fileIDs = true, mapping.files, mapping.ids
		item.Scope, err = quarantineScopeOf(config.LibraryID, all, item.fileIDs)
		if err != nil {
			return item, err
		}
	}
	classified := quarantineReconcileOutcome(intent.Action, all, observed, item.fileIDs)
	item.State, item.Entries, item.FileStates = classified.State, classified.Result.Entries, classified.Result.Files
	if op == nil {
		item.Evidence = adoptedQuarantineEvidence(config, item, all)
	}
	return item, nil
}

func surveyUnwrittenQuarantine(s *api.Scope, config librarycleanup.Configuration, journal *librarycleanup.Journal, op media.Row,
	chains map[librarycleanup.ItemKey]librarycleanup.Item) (quarantineReconcileItem, error) {
	item := emptyReconcileItem()
	recorded := scanText(op, "state")
	item.OperationID, item.Action, item.Recorded = scanText(op, "id"), scanText(op, "action"), &recorded
	item.Epoch, item.At = int64(scanInt(op, "epoch")), int64(scanInt(op, "created_at"))
	if item.Action == "purge" {
		return reconcileUnwrittenPurge(s, config, item, op)
	}
	snapshot, err := decodeQuarantineSnapshot(op)
	if err != nil || snapshot.Unmapped || snapshot.ItemID == "" {
		return item, err
	}
	if !fileeffects.ValidID(snapshot.ItemID) {
		return item, api.Fail(503, "Library recovery evidence is unreadable. Existing media and evidence are preserved.")
	}
	item.ItemID = &snapshot.ItemID
	key := librarycleanup.ItemKey{OperationID: item.OperationID, ItemID: snapshot.ItemID}
	item.Target = &key
	all := snapshot.Entries
	var observed []librarycleanup.Observation
	check := func() error { return nil }
	if item.Action == "quarantine" {
		observed, err = journal.ObservePlan(key, all, check)
	} else {
		item.Target = snapshot.From
		all = nil
		if item.Target != nil {
			all = chains[*item.Target].Intent.Entries
			if len(all) > 0 {
				observed, err = journal.Observe(*item.Target, check)
			}
		}
	}
	if err != nil {
		return item, err
	}
	if observed != nil {
		item.Observed = observed
	}
	classified := quarantineReconcileOutcome(item.Action, all, observed, snapshot.FileIDs)
	state, states := classified.State, classified.Result.Files
	if state != "unknown" {
		if item.Action == "quarantine" && state != "not-moved" {
			state = "unknown"
		} else {
			state = "not-moved"
		}
	}
	for id, value := range states {
		if item.Action == "recover" && state == "not-moved" {
			states[id] = "unknown"
			if prior := snapshot.Prior[id].State; prior != nil {
				states[id] = *prior
			}
		} else if item.Action == "quarantine" && state == "unknown" && value == "available" {
			states[id] = "unknown"
		}
	}
	item.Mapped, item.Files, item.fileIDs = true, snapshot.Files, snapshot.FileIDs
	item.State, item.Entries, item.FileStates, item.Scope = state, classified.Result.Entries, states, snapshot.Scope
	item.Retire, err = oldQuarantineOwner(s, op, snapshot.Scope)
	return item, err
}

func (c *libraryCleanup) surveyQuarantine(r *api.Request, config librarycleanup.Configuration, journal *librarycleanup.Journal) (snapshot quarantineReconcileSnapshot, err error) {
	head, err := journal.Head()
	if err != nil {
		return snapshot, err
	}
	known, err := journal.Items()
	if err != nil {
		return snapshot, err
	}
	chains := make(map[librarycleanup.ItemKey]librarycleanup.Item, len(known))
	for _, item := range known {
		chains[item.Intent.ItemKey] = item
	}
	snapshot = quarantineReconcileSnapshot{LibraryID: config.LibraryID, Configuration: config.Identity, Head: head,
		Items: []quarantineReconcileItem{}}
	err = r.Read(func(s *api.Scope) error {
		if err := libraryLifecycleAdmin(s); err != nil {
			return err
		}
		witness, err := quarantineJournalRow(s, config.LibraryID)
		if err != nil {
			return err
		}
		snapshot.Witness = quarantineWitness(witness)
		snapshot.Reasons, err = c.quarantineReconcileReasons(s, config.LibraryID, config.Identity)
		if err != nil {
			return err
		}
		if head != snapshot.Witness {
			snapshot.Reasons = append(snapshot.Reasons, "journal-ahead")
		}
		if len(known) > 0 && slices.Contains(snapshot.Reasons, "configuration-changed") {
			return api.Fail(409, "This library’s recovery storage or folder changed while retained evidence exists. Restore the previous configuration; nothing was changed.")
		}
		operations, err := scanRows(s, "SELECT * FROM media_quarantine_operations WHERE library_id=? ORDER BY created_at,rowid LIMIT 10001", config.LibraryID)
		if err != nil {
			return err
		}
		tooMany := api.Fail(413, "Too many unresolved operations for one review. Existing files are preserved.")
		if len(operations) > 10000 {
			return tooMany
		}
		ops := make(map[string]media.Row, len(operations))
		for _, row := range operations {
			ops[scanText(row, "id")] = row
		}
		raw, err := quarantineSetting(s, "media_lifecycle_epoch")
		if err != nil {
			return err
		}
		epoch, err := strconv.ParseInt(raw, 10, 64)
		if err != nil {
			return fmt.Errorf("invalid stored library lifecycle epoch: %w", err)
		}
		snapshot.Epoch = epoch
		seen := map[string]bool{}
		mappings := map[string]*quarantineMapping{}
		for _, item := range known {
			intent := item.Intent
			snapshot.Epoch = max(snapshot.Epoch, intent.Epoch)
			op := ops[intent.OperationID]
			if op != nil && item.Sequence <= snapshot.Witness.Sequence {
				needs, err := quarantineNeedsReview(s, op)
				if err != nil {
					return err
				}
				if !needs {
					continue
				}
			}
			seen[intent.OperationID] = true
			view, err := c.surveyJournalItem(s, config, journal, item, ops, chains, mappings)
			if err != nil {
				return err
			}
			snapshot.Items = append(snapshot.Items, view)
			if len(snapshot.Items) > 40 {
				return tooMany
			}
		}
		for _, op := range operations {
			id := scanText(op, "id")
			if seen[id] || c.executing(config.LibraryID, id) {
				continue
			}
			needs, err := quarantineNeedsReview(s, op)
			if err != nil {
				return err
			}
			if !needs {
				continue
			}
			item, err := surveyUnwrittenQuarantine(s, config, journal, op, chains)
			if err != nil {
				return err
			}
			snapshot.Items = append(snapshot.Items, item)
			if len(snapshot.Items) > 40 {
				return tooMany
			}
		}
		if slices.ContainsFunc(snapshot.Items, func(item quarantineReconcileItem) bool {
			return item.Recorded != nil && *item.Recorded == "unknown"
		}) {
			snapshot.Reasons = append(snapshot.Reasons, "unknown-operation")
		}
		if len(snapshot.Reasons) == 0 {
			return api.Fail(409, "This library does not need reconciliation.")
		}
		snapshot.Nonce, err = quarantineSetting(s, "media_lifecycle_restored")
		return err
	})
	return snapshot, err
}
