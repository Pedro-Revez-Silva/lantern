package routes

import (
	"errors"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/librarycleanup"
	"lantern/internal/media"
)

func (plan libraryPurgeSnapshot) resources() []api.ClaimResource {
	out := make([]api.ClaimResource, 0, len(plan.Scope))
	for _, entry := range plan.Scope {
		out = append(out, entry.semantic())
	}
	return out
}

func (plan libraryPurgeSnapshot) wire() *jsjson.Object {
	slots, protect, prior := jsjson.NewObject(), jsjson.NewObject(), jsjson.NewObject()
	for _, id := range plan.FileIDs {
		slots.Set(id, plan.Slots[id])
		protect.Set(id, plan.Protect[id])
		prior.Set(id, plan.Prior[id])
	}
	scope := make([]*jsjson.Object, 0, len(plan.Scope))
	for _, entry := range plan.Scope {
		scope = append(scope, entry.wire())
	}
	snapshot := retentionObject("action", plan.Action, "libraryId", plan.LibraryID, "configuration", plan.Configuration,
		"from", plan.From, "files", plan.Files, "fileIds", plan.FileIDs, "entries", plan.Entries, "slots", slots, "removedBefore", plan.RemovedBefore,
		"protect", protect, "bindings", plan.Bindings, "keeps", plan.Keeps, "note", plan.Note, "scope", scope, "prior", prior,
		"retainedSince", plan.RetainedSince, "dwellMs", plan.DwellMS, "policyRevision", plan.PolicyRevision, "bytes", plan.Bytes)
	if plan.ItemID != "" {
		snapshot.Set("itemId", plan.ItemID)
	}
	return snapshot
}

func libraryPurgeKind(slot string) string {
	switch {
	case slot == "main":
		return "media"
	case strings.HasPrefix(slot, "alias-"):
		return "alias"
	default:
		return "caption"
	}
}

func libraryPurgeReview(snapshot libraryPurgeSnapshot, id, digest string, expires int64) *jsjson.Object {
	counts := map[string]int{}
	for _, entry := range snapshot.Entries {
		counts[libraryPurgeKind(entry.Slot)]++
	}
	return retentionObject("id", id, "action", "purge", "libraryId", snapshot.LibraryID, "operationId", snapshot.From.OperationID, "digest", digest, "expiresAt", expires,
		"files", snapshot.Files, "entries", len(snapshot.Entries), "media", counts["media"], "aliases", counts["alias"], "captions", counts["caption"],
		"alreadyRemoved", len(snapshot.RemovedBefore), "bytes", snapshot.Bytes, "retainedSince", snapshot.RetainedSince, "eligibleAt", snapshot.RetainedSince+float64(snapshot.DwellMS),
		"dwellDays", math.Floor(float64(snapshot.DwellMS)/libraryPurgeDay+0.5), "note", snapshot.Note, "explanation", libraryPurgeExplanation)
}

func originalPurgeQuarantine(q recordingQueries, id string) (media.Row, error) {
	op, err := quarantineOperationRow(q, id)
	if err == nil && scanText(op, "action") != "quarantine" {
		err = api.Fail(404, "This retained operation is unavailable.")
	}
	return op, err
}

func (c *libraryCleanup) earlierLibraryPurges(q recordingQueries, chain []librarycleanup.Item, origin string) (map[string]bool, map[string]bool, error) {
	slots, operations := map[string]bool{}, map[string]bool{}
	for _, item := range chain {
		if item.Intent.Action != "purge" || item.Intent.From.OperationID != origin {
			continue
		}
		op, err := quarantineOperationRow(q, item.Intent.OperationID)
		if err != nil {
			return nil, nil, err
		}
		if !slices.Contains([]string{"purged", "partial", "not-moved"}, scanText(op, "state")) || c.executing("", item.Intent.OperationID) {
			return nil, nil, api.Fail(409, "An earlier removal of these files is unconfirmed. Review reconciliation first.")
		}
		for _, slot := range item.Removed {
			slots[slot] = true
		}
		operations[item.Intent.OperationID] = true
	}
	return slots, operations, nil
}

func libraryPurgeRemovedSlots(q recordingQueries, quarantine string) (map[string]bool, error) {
	rows, err := scanRows(q, `SELECT t.slot,o.snapshot FROM media_purge_tombstones t JOIN media_quarantine_operations o
		ON o.id=t.operation_id WHERE o.action='purge'`)
	if err != nil {
		return nil, err
	}
	slots := map[string]bool{}
	for _, row := range rows {
		if refersToQuarantine(row, quarantine) {
			slots[scanText(row, "slot")] = true
		}
	}
	return slots, nil
}

func (c *libraryCleanup) retainedPurgeLocator(q recordingQueries, config media.Configuration) retainedKeepLocator {
	roots := map[string]string{}
	for _, library := range config.Libraries {
		if library.Quarantine != "" {
			roots[library.ID] = library.Quarantine
		}
	}
	return func(file media.Row) (*arrFileProof, bool) {
		id := scanText(file, "id")
		row, err := quarantineCurrent(q, id)
		if err != nil || row == nil {
			return nil, false
		}
		var original string
		if scanText(row, "action") == "quarantine" {
			original = scanText(row, "operation_id")
		} else {
			snapshot, err := decodeQuarantineSnapshot(row)
			if err != nil || snapshot.From == nil {
				return nil, false
			}
			original = snapshot.From.OperationID
		}
		op, err := originalPurgeQuarantine(q, original)
		if err != nil {
			return nil, false
		}
		snapshot, err := decodeQuarantineSnapshot(op)
		if err != nil || snapshot.Unmapped || snapshot.ItemID == "" {
			return nil, false
		}
		media := []librarycleanup.Entry{}
		for _, entry := range snapshot.Entries {
			if entry.FileID == id && !strings.HasPrefix(entry.Slot, "side-") {
				media = append(media, entry)
			}
		}
		if len(media) == 0 {
			return nil, false
		}
		removed, err := libraryPurgeRemovedSlots(q, original)
		if err != nil {
			return nil, false
		}
		live := slices.DeleteFunc(media, func(entry librarycleanup.Entry) bool { return removed[entry.Slot] })
		state := scanText(row, "state")
		if state == "purged" {
			return nil, len(live) == 0
		}
		if state != "quarantined" && state != "partially-purged" {
			return nil, false
		}
		if len(live) == 0 {
			return nil, true
		}
		root := roots[scanText(file, "library_id")]
		if root == "" {
			return nil, false
		}
		path := filepath.Join(root, librarycleanup.StagedRelative(librarycleanup.ItemKey{OperationID: original, ItemID: snapshot.ItemID}, live[0].Slot))
		observed, _, err := librarycleanup.Inspect(root, path)
		if err != nil {
			return nil, false
		}
		return quarantinePhysical(observed), false
	}
}

func (c *libraryCleanup) captureLibraryPurge(r *api.Request, id, note string, config librarycleanup.Configuration, journal *librarycleanup.Journal) (libraryPurgeSnapshot, error) {
	plan := libraryPurgeSnapshot{Action: "purge", LibraryID: config.LibraryID, Configuration: config.Identity, Note: note,
		Files: []quarantineFile{}, FileIDs: []string{}, Entries: []libraryPurgeEntry{},
		Slots: map[string][]string{}, RemovedBefore: []string{}, Protect: map[string]libraryRetentionIdentity{}, Prior: map[string]libraryPurgePrior{}}
	head, err := journal.Head()
	if err != nil {
		return plan, err
	}
	chain, err := journal.Items()
	if err != nil {
		return plan, err
	}
	var recorded []librarycleanup.Entry
	var removed map[string]bool
	err = r.Read(func(s *api.Scope) error {
		if err := libraryLifecycleAdmin(s); err != nil {
			return err
		}
		op, err := originalPurgeQuarantine(s, id)
		if err != nil {
			return err
		}
		original, err := decodeQuarantineSnapshot(op)
		if err != nil {
			return err
		}
		if original.Unmapped || original.ItemID == "" {
			return api.Fail(409, "Journal evidence the database cannot map exactly is never removed.")
		}
		if scanText(op, "state") != "quarantined" {
			return api.Fail(409, "Only a fully retained operation can be reviewed for permanent removal.")
		}
		if original.Configuration != config.Identity || scanText(op, "library_id") != config.LibraryID {
			return api.Fail(409, quarantineReconcileFirst)
		}
		if err := c.requireReconciled(s, config, &head); err != nil {
			return err
		}
		plan.From = librarycleanup.ItemKey{OperationID: id, ItemID: original.ItemID}
		match := slices.IndexFunc(chain, func(item librarycleanup.Item) bool {
			return item.Intent.ItemKey == plan.From && item.Intent.Action == "quarantine"
		})
		if match < 0 || !sameQuarantineEvidence(chain[match].Intent.Entries, original.Entries) {
			return quarantineChanged()
		}
		recorded = original.Entries
		var earlier map[string]bool
		removed, earlier, err = c.earlierLibraryPurges(s, chain, id)
		if err != nil {
			return err
		}
		if err := purgePriorAvailability(s, &plan, original.FileIDs, earlier); err != nil {
			return err
		}
		for _, file := range original.Files {
			if slices.Contains(plan.FileIDs, file.ID) {
				plan.Files = append(plan.Files, file)
			}
		}
		return capturePurgeDwell(s, &plan)
	})
	if err != nil {
		return plan, err
	}
	if err := captureLibraryPurgeEntries(r, &plan, config, recorded, removed); err != nil {
		return plan, err
	}
	resolved := c.media.Resolve()
	err = r.Read(func(s *api.Scope) error {
		if err := libraryLifecycleAdmin(s); err != nil {
			return err
		}
		locate := c.retainedPurgeLocator(s, resolved)
		if err := checkPurgeSourceFacts(s, plan, recorded, locate); err != nil {
			return err
		}
		var err error
		plan.Bindings, err = c.quarantineBindings(s, plan.FileIDs)
		if err != nil {
			return err
		}
		plan.Keeps, err = quarantineKeptDigest(s)
		return err
	})
	if err != nil {
		return plan, err
	}
	plan.Scope, err = quarantineScopeOf(plan.LibraryID, recorded, plan.FileIDs)
	return plan, err
}

func purgePriorAvailability(q recordingQueries, plan *libraryPurgeSnapshot, ids []string, earlier map[string]bool) error {
	for _, id := range ids {
		row, err := firstRow(q, `SELECT a.state,a.operation_id,f.present FROM media_file_availability a
			JOIN files f ON f.id=a.file_id WHERE a.file_id=?`, id)
		if err != nil {
			return err
		}
		state, owner := scanText(row, "state"), scanText(row, "operation_id")
		owned := state == "quarantined" && (owner == plan.From.OperationID || earlier[owner]) ||
			(state == "partially-purged" || state == "purged") && earlier[owner]
		if !owned {
			return api.Fail(409, "These files are not all exactly retained by this operation now. Resolve partial, conflict or unknown files first.")
		}
		if state == "purged" {
			continue
		}
		plan.Prior[id] = libraryPurgePrior{state, owner, scanInt(row, "present")}
		plan.FileIDs = append(plan.FileIDs, id)
	}
	if len(plan.FileIDs) == 0 {
		return api.Fail(409, "Nothing retained by this operation remains to remove.")
	}
	return nil
}

func capturePurgeDwell(s *api.Scope, plan *libraryPurgeSnapshot) error {
	policy, err := requireLibraryPurge(s, nil)
	if err != nil {
		return err
	}
	row, err := firstRow(s, "SELECT MAX(at) at FROM media_quarantine_audit WHERE operation_id=?", plan.From.OperationID)
	if err != nil {
		return err
	}
	plan.PolicyRevision, plan.DwellMS = policyRevision(policy), retentionNumber(policy, "dwell_ms")
	retained := row["at"].JS()
	plan.RetainedSince = api.Number(retained)
	if retained == nil || math.IsNaN(plan.RetainedSince) || math.IsInf(plan.RetainedSince, 0) || plan.RetainedSince > float64(s.Now()) {
		return api.Fail(409, "When these files were retained cannot be established. Nothing was removed.")
	}
	if float64(s.Now()) < plan.RetainedSince+float64(plan.DwellMS) {
		return api.Fail(409, "The recovery window for these files has not ended. Nothing was removed.")
	}
	return nil
}

func captureLibraryPurgeEntries(r *api.Request, plan *libraryPurgeSnapshot, config librarycleanup.Configuration, recorded []librarycleanup.Entry, removed map[string]bool) error {
	reduced := map[libraryRetentionIdentity]int{}
	bytes := map[libraryRetentionIdentity]bool{}
	for _, entry := range recorded {
		if !removed[entry.Slot] {
			continue
		}
		if _, _, err := librarycleanup.Inspect(config.Root, filepath.Join(config.Root, librarycleanup.StagedRelative(plan.From, entry.Slot))); !errors.Is(err, os.ErrNotExist) {
			return quarantineChanged()
		}
		plan.RemovedBefore = append(plan.RemovedBefore, entry.Slot)
		reduced[libraryRetentionIdentity{entry.Identity.Device, entry.Identity.Inode}]++
	}
	for _, entry := range recorded {
		if err := r.Read(libraryLifecycleAdmin); err != nil {
			return err
		}
		live := slices.Contains(plan.FileIDs, entry.FileID)
		if live {
			plan.Slots[entry.FileID] = append(plan.Slots[entry.FileID], entry.Slot)
		}
		if removed[entry.Slot] {
			continue
		}
		if !live {
			return quarantineChanged()
		}
		current, _, err := inspectQuarantinePath(config.Root, filepath.Join(config.Root, librarycleanup.StagedRelative(plan.From, entry.Slot)))
		if err != nil {
			return err
		}
		expected := entry.Identity
		key := libraryRetentionIdentity{expected.Device, expected.Inode}
		expected.Links -= reduced[key]
		if expected != current {
			return quarantineChanged()
		}
		if !bytes[key] {
			plan.Bytes += api.Number(current.Size)
			bytes[key] = true
		}
		plan.Entries = append(plan.Entries, libraryPurgeEntry{entry.Slot, entry.FileID, current})
	}
	if len(plan.Entries) == 0 {
		return api.Fail(409, "Nothing retained by this operation remains to remove.")
	}
	slices.SortStableFunc(plan.Entries, func(a, b libraryPurgeEntry) int {
		return flag(libraryPurgeKind(a.Slot) == "caption") - flag(libraryPurgeKind(b.Slot) == "caption")
	})
	return nil
}

func checkPurgeSourceFacts(s *api.Scope, plan libraryPurgeSnapshot, recorded []librarycleanup.Entry, locate retainedKeepLocator) error {
	set := scanStrings(plan.FileIDs)
	found, err := cleanupExists(s, "SELECT 1 FROM download_files WHERE file_id IN (SELECT value FROM json_each(?)) LIMIT 1", set)
	if err != nil {
		return err
	}
	if found {
		return api.Fail(409, "Download-client payloads are excluded from filesystem actions.")
	}
	for _, id := range plan.FileIDs {
		title, err := firstRow(s, "SELECT t.sample FROM files f JOIN titles t ON t.id=f.title_id WHERE f.id=?", id)
		if err != nil {
			return err
		}
		if title == nil || title["sample"].Truthy() {
			return api.Fail(403, "Sample media is excluded from lifecycle actions.")
		}
	}
	if err := quarantineActivity(s, plan.FileIDs, s.Now()); err != nil {
		return err
	}
	for _, id := range plan.FileIDs {
		index := slices.IndexFunc(recorded, func(entry librarycleanup.Entry) bool {
			return entry.FileID == id && libraryPurgeKind(entry.Slot) != "caption"
		})
		if index < 0 {
			return quarantineChanged()
		}
		identity := recorded[index].Identity
		plan.Protect[id] = libraryRetentionIdentity{identity.Device, identity.Inode}
		protection, err := fileProtection(s, id, quarantinePhysical(identity), locate)
		if err != nil {
			return err
		}
		switch protection {
		case fileKept:
			return api.Fail(409, "Permanent protection prevents removing one of these files.")
		case fileUnprotected:
		default:
			return api.Fail(409, "File protection cannot be fully verified. Nothing was removed.")
		}
	}
	return nil
}

func (c *libraryCleanup) previewLibraryPurge(r *api.Request, id, note string) (api.Response, error) {
	var library string
	err := r.Read(func(s *api.Scope) error {
		if err := libraryLifecycleAdmin(s); err != nil {
			return err
		}
		if err := c.requireLifecycleActive(r.Kernel(), s); err != nil {
			return err
		}
		if _, err := requireLibraryPurge(s, nil); err != nil {
			return err
		}
		op, err := originalPurgeQuarantine(s, id)
		library = scanText(op, "library_id")
		return err
	})
	if err != nil {
		return api.Response{}, err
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
	plan, err := c.captureLibraryPurge(r, id, note, config, journal)
	if err != nil {
		return api.Response{}, err
	}
	if err := r.Read(func(s *api.Scope) error {
		for _, target := range plan.resources() {
			conflict, err := s.ClaimConflict("lifecycle", target)
			if err != nil {
				return err
			}
			if conflict {
				return api.Fail(409, "This media has unresolved ownership. Finish that work before review.")
			}
		}
		return nil
	}); err != nil {
		return api.Response{}, err
	}
	var preview, digest string
	var expires int64
	err = r.Write(func(w *api.Writing) error {
		if err := c.checkLibraryPurgeBinding(r.Kernel(), &w.Scope, plan); err != nil {
			return err
		}
		var err error
		preview, digest, expires, err = putQuarantinePreview(w, "purge", note, plan.wire())
		return err
	})
	return purgeResponse(201, libraryPurgeReview(plan, preview, digest, expires), err)
}
