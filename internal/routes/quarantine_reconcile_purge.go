package routes

import (
	"encoding/json"
	"path/filepath"
	"slices"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/jsjson"
	"lantern/internal/librarycleanup"
	"lantern/internal/media"
)

var libraryPurgeMessages = map[string]string{
	"claimed":   "Prepared; nothing has been removed yet.",
	"moving":    "Permanently removing the reviewed retained files now.",
	"purged":    "The reviewed retained files were permanently deleted. Catalogue records and history are kept and marked as deleted.",
	"not-moved": "Nothing was removed. The files stay retained and recoverable.",
	"partial":   "Only some retained entries were permanently deleted. The rest stay retained and protected; nothing deleted can be restored.",
	"unknown":   "Lantern could not confirm what was removed. These files stay unavailable and protected until reconciliation. Nothing is retried.",
}

type libraryPurgeEntry struct {
	Slot     string               `json:"slot"`
	FileID   string               `json:"fileId"`
	Identity fileeffects.Identity `json:"identity"`
}

type libraryPurgePrior struct {
	State       string `json:"state"`
	OperationID string `json:"operationId"`
	Present     int    `json:"present"`
}

type libraryPurgeSnapshot struct {
	Action         string                              `json:"action"`
	LibraryID      string                              `json:"libraryId"`
	Configuration  string                              `json:"configuration"`
	From           librarycleanup.ItemKey              `json:"from"`
	Files          []quarantineFile                    `json:"files"`
	FileIDs        []string                            `json:"fileIds"`
	Entries        []libraryPurgeEntry                 `json:"entries"`
	Slots          map[string][]string                 `json:"slots"`
	RemovedBefore  []string                            `json:"removedBefore"`
	Protect        map[string]libraryRetentionIdentity `json:"protect"`
	Bindings       string                              `json:"bindings"`
	Keeps          string                              `json:"keeps"`
	Note           string                              `json:"note"`
	RetainedSince  int64                               `json:"retainedSince"`
	DwellMS        int64                               `json:"dwellMs"`
	PolicyRevision int64                               `json:"policyRevision"`
	Bytes          float64                             `json:"bytes"`
	Prior          map[string]libraryPurgePrior        `json:"prior"`
	Scope          []quarantineScope                   `json:"scope"`
	ItemID         string                              `json:"itemId"`
	Unmapped       bool                                `json:"unmapped"`
}

func decodeLibraryPurgeSnapshot(row media.Row) (libraryPurgeSnapshot, error) {
	var snapshot libraryPurgeSnapshot
	if err := json.Unmarshal([]byte(scanText(row, "snapshot")), &snapshot); err != nil {
		return snapshot, api.Fail(503, "Library recovery evidence is unreadable. Existing media and evidence are preserved.")
	}
	return snapshot, nil
}

func classifyLibraryPurge(entries []libraryPurgeEntry, observed []librarycleanup.PurgeObservation, reported, ids []string,
	slots map[string][]string, removedBefore []string, prior map[string]libraryPurgePrior) quarantineOutcome {
	places := make([]quarantineEntryResult, 0, len(entries))
	counts := map[string]int{}
	for i, entry := range entries {
		place := "unknown"
		if i < len(observed) && observed[i].Slot == entry.Slot {
			observation := observed[i]
			if slices.Contains(reported, entry.Slot) {
				if observation.Staged == librarycleanup.Missing && observation.Hold == "missing" {
					place = "removed"
				}
			} else {
				siblings := 0
				for _, other := range entries {
					if other.Identity.Device == entry.Identity.Device && other.Identity.Inode == entry.Identity.Inode &&
						slices.Contains(reported, other.Slot) {
						siblings++
					}
				}
				if observation.Staged == librarycleanup.Matches && observation.Hold == "missing" &&
					observation.Links != nil && *observation.Links == entry.Identity.Links-siblings {
					place = "staged"
				}
			}
		}
		counts[place]++
		places = append(places, quarantineEntryResult{entry.Slot, entry.FileID, place})
	}
	files := make(map[string]string, len(ids))
	for _, id := range ids {
		var own, removed int
		unknown := false
		for _, place := range places {
			if place.FileID == id {
				own++
				if place.Place == "removed" {
					removed++
				}
				unknown = unknown || place.Place == "unknown"
			}
		}
		planned, known := slots[id]
		total := own
		if known {
			total = len(planned)
			for _, slot := range planned {
				if slices.Contains(removedBefore, slot) {
					removed++
				}
			}
		}
		switch {
		case unknown:
			files[id] = "unknown"
		case removed == total:
			files[id] = "purged"
		case removed == 0:
			files[id] = "quarantined"
			if saved, ok := prior[id]; ok {
				files[id] = saved.State
			}
		default:
			files[id] = "partially-purged"
		}
	}
	state := "partial"
	switch {
	case counts["unknown"] != 0:
		state = "unknown"
	case counts["removed"] == len(places):
		state = "purged"
	case counts["staged"] == len(places):
		state = "not-moved"
	}
	return quarantineOutcome{state, quarantineResult{Entries: places, Files: files}}
}

func reconcileUnwrittenPurge(s *api.Scope, config librarycleanup.Configuration, item quarantineReconcileItem, row media.Row) (quarantineReconcileItem, error) {
	snapshot, err := decodeLibraryPurgeSnapshot(row)
	if err != nil || snapshot.ItemID == "" || snapshot.Unmapped {
		return item, err
	}
	item.ItemID, item.Target, item.Mapped = &snapshot.ItemID, &snapshot.From, true
	item.Files, item.fileIDs, item.Scope, item.State = snapshot.Files, snapshot.FileIDs, snapshot.Scope, "not-moved"
	for _, id := range snapshot.FileIDs {
		item.FileStates[id] = snapshot.Prior[id].State
	}
	for _, entry := range snapshot.Entries {
		path := filepath.Join(config.Root, librarycleanup.StagedRelative(snapshot.From, entry.Slot))
		observed, _, err := librarycleanup.Inspect(config.Root, path)
		place := "staged"
		if err != nil || observed != entry.Identity {
			place = "unknown"
			item.State, item.FileStates[entry.FileID] = "unknown", "unknown"
		}
		item.Entries = append(item.Entries, quarantineEntryResult{entry.Slot, entry.FileID, place})
	}
	item.Retire, err = oldQuarantineOwner(s, row, snapshot.Scope)
	return item, err
}

func reconcilePurgeItem(s *api.Scope, config librarycleanup.Configuration, journal *librarycleanup.Journal, item quarantineReconcileItem, known librarycleanup.Item,
	all []librarycleanup.Entry, operations map[string]media.Row, chains map[librarycleanup.ItemKey]librarycleanup.Item,
	mappings map[string]*quarantineMapping) (quarantineReconcileItem, error) {
	intent := known.Intent
	fileOf := map[string]string{}
	for _, entry := range all {
		fileOf[entry.Slot] = entry.FileID
	}
	ids := []string{}
	entries := make([]libraryPurgeEntry, 0, len(intent.PurgeEntries))
	for _, entry := range intent.PurgeEntries {
		id := fileOf[entry.Slot]
		entries = append(entries, libraryPurgeEntry{entry.Slot, id, entry.Identity})
		if !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
	}
	observed, err := journal.ObservePurge(intent.ItemKey, func() error { return nil })
	if err != nil {
		return item, err
	}
	item.Observed = observed
	row := operations[intent.OperationID]
	var snapshot libraryPurgeSnapshot
	if row != nil {
		snapshot, err = decodeLibraryPurgeSnapshot(row)
		if err != nil {
			return item, err
		}
		recorded := scanText(row, "state")
		item.Recorded = &recorded
		item.Retire, err = oldQuarantineOwner(s, row, snapshot.Scope)
		if err != nil {
			return item, err
		}
	}
	earlier := []librarycleanup.Item{}
	for _, entry := range chains {
		if entry.Intent.Action == "purge" && entry.Intent.From.OperationID == intent.From.OperationID && entry.Intent.Epoch < intent.Epoch {
			earlier = append(earlier, entry)
		}
	}
	slices.SortFunc(earlier, func(a, b librarycleanup.Item) int { return a.Sequence - b.Sequence })
	removedBefore := []string{}
	for _, entry := range earlier {
		removedBefore = append(removedBefore, entry.Removed...)
	}
	slots := map[string][]string{}
	for _, entry := range all {
		if slices.Contains(ids, entry.FileID) {
			slots[entry.FileID] = append(slots[entry.FileID], entry.Slot)
		}
	}
	parent, err := mappedQuarantine(operations[intent.From.OperationID])
	if err != nil {
		return item, err
	}
	if parent == nil {
		parent = mappings[intent.From.OperationID]
	}
	if row != nil && !snapshot.Unmapped {
		item.Mapped, item.Files = true, snapshot.Files
	} else if parent != nil {
		item.Mapped = true
		for _, fact := range parent.files {
			if slices.Contains(ids, fact.ID) {
				item.Files = append(item.Files, fact)
			}
		}
	}
	if row != nil {
		item.Scope = snapshot.Scope
	} else if item.Mapped {
		item.Scope, err = quarantineScopeOf(config.LibraryID, all, ids)
		if err != nil {
			return item, err
		}
	}
	classified := classifyLibraryPurge(entries, observed, known.Removed, ids, slots, removedBefore, snapshot.Prior)
	item.State, item.Entries, item.FileStates, item.fileIDs = classified.State, classified.Result.Entries, classified.Result.Files, ids
	if row == nil {
		item.Evidence = adoptedPurgeEvidence(config, item, entries, slots, removedBefore)
	}
	return item, nil
}

func adoptedPurgeEvidence(config librarycleanup.Configuration, item quarantineReconcileItem, entries []libraryPurgeEntry,
	slots map[string][]string, removed []string) *jsjson.Object {
	out := jsjson.NewObject()
	out.Set("action", "purge")
	out.Set("libraryId", config.LibraryID)
	out.Set("configuration", config.Identity)
	out.Set("files", item.Files)
	out.Set("fileIds", item.fileIDs)
	out.Set("entries", entries)
	sorted := jsjson.NewObject()
	for _, id := range item.fileIDs {
		sorted.Set(id, slots[id])
	}
	out.Set("slots", sorted)
	out.Set("removedBefore", removed)
	out.Set("from", item.Target)
	out.Set("itemId", *item.ItemID)
	scope := make([]*jsjson.Object, 0, len(item.Scope))
	for _, entry := range item.Scope {
		scope = append(scope, entry.wire())
	}
	out.Set("scope", scope)
	out.Set("prior", jsjson.NewObject())
	out.Set("note", "Recorded by reconciliation from journal evidence.")
	out.Set("reconciled", true)
	out.Set("unmapped", !item.Mapped)
	return out
}
