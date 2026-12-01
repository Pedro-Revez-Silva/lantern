package routes

import (
	"bytes"
	"errors"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/librarycleanup"
	"lantern/internal/media"
)

const quarantineExplanation = "Move only these reviewed library files and their listed caption files into private recovery storage. They become unavailable to everyone until recovered. Catalogue identities and viewing history stay intact. Watched status does not select these files. Nothing is permanently deleted."
const quarantineRecoveryExplanation = "Return the retained files to their exact original library locations. Existing occupants are never replaced. Catalogue identities, reviewed ranges and viewing history stay intact."
const quarantineUnavailable = "This recovery operation is unavailable."
const quarantineConflict = "This media is active or has unresolved ownership. Finish that work before reviewing removal."

type quarantineReview struct {
	ID          string           `json:"id"`
	Action      string           `json:"action"`
	LibraryID   string           `json:"libraryId"`
	OperationID *string          `json:"operationId"`
	Digest      string           `json:"digest"`
	ExpiresAt   int64            `json:"expiresAt"`
	Files       []quarantineFile `json:"files"`
	Entries     int              `json:"entries"`
	Aliases     int              `json:"aliases"`
	Captions    int              `json:"captions"`
	Bytes       float64          `json:"bytes"`
	Note        string           `json:"note"`
	Explanation string           `json:"explanation"`
}

func quarantineInput(input any, action string) ([]string, string, error) {
	invalid := api.Fail(400, quarantineReviewFields)
	object, ok := input.(*jsjson.Object)
	if !ok {
		return nil, "", invalid
	}
	note := ""
	expected := 1
	if raw, hasNote := object.Get("note"); hasNote {
		text, ok := raw.(string)
		note = jsstring.Trim(text)
		if !ok || jsstring.Length(note) > 1000 {
			return nil, "", invalid
		}
		expected++
	}
	if object.Len() != expected {
		return nil, "", invalid
	}
	if action == "recover" || action == "purge" {
		id, ok := cleanupIdentity(cleanupField(object, "operationId"))
		if !ok {
			return nil, "", invalid
		}
		return []string{id}, note, nil
	}
	list, ok := cleanupField(object, "fileIds").([]any)
	if !ok || len(list) == 0 || len(list) > 8 {
		return nil, "", invalid
	}
	ids := make([]string, 0, len(list))
	for _, value := range list {
		id, ok := value.(string)
		if !ok || !quarantineFileID.MatchString(id) {
			return nil, "", invalid
		}
		ids = append(ids, id)
	}
	return ids, note, nil
}

func inspectQuarantinePath(root, path string) (fileeffects.Identity, string, error) {
	identity, relative, err := librarycleanup.Inspect(root, path)
	if err != nil {
		if errors.Is(err, fileeffects.ErrUnsafe) {
			return identity, "", quarantineChanged()
		}
		return identity, "", api.Fail(409, "A reviewed file is missing or unreadable. Nothing was moved.")
	}
	return identity, relative, nil
}

func quarantineCompareFileIDs(a, b string) int {
	const weight = "_-:.0123456789abcdefghijklmnopqrstuvwxyz"
	aLower, bLower := strings.ToLower(a), strings.ToLower(b)
	for i := 0; i < min(len(aLower), len(bLower)); i++ {
		left, right := strings.IndexByte(weight, aLower[i]), strings.IndexByte(weight, bLower[i])
		if left != right {
			return left - right
		}
	}
	if len(a) != len(b) {
		return len(a) - len(b)
	}
	for i := range len(a) {
		if a[i] != b[i] {
			return int(b[i]) - int(a[i])
		}
	}
	return 0
}

type quarantineFound struct {
	row      media.Row
	identity fileeffects.Identity
	relative string
}

func quarantineAliases(q recordingQueries, config librarycleanup.Configuration, rows []media.Row) ([]quarantineFound, error) {
	all := map[string]quarantineFound{}
	for _, row := range rows {
		identity, _, err := inspectQuarantinePath(config.SourceRoot, scanText(row, "path"))
		if err != nil {
			return nil, err
		}
		if identity.Device != config.Source.Device {
			return nil, quarantineChanged()
		}
		aliases, err := scanRows(q, `SELECT DISTINCT f.* FROM catalogued_file_identities i JOIN files f ON f.id=i.file_id
			WHERE i.device=? AND i.inode=? ORDER BY f.id`, identity.Device, identity.Inode)
		if err != nil {
			return nil, err
		}
		for _, alias := range append([]media.Row{row}, aliases...) {
			actual, relative, err := inspectQuarantinePath(config.SourceRoot, scanText(alias, "path"))
			if err != nil || actual.Device != identity.Device || actual.Inode != identity.Inode {
				continue
			}
			if scanText(alias, "source") != "library" || !alias["present"].Truthy() || scanText(alias, "library_id") != config.LibraryID {
				return nil, api.Fail(409, "Every physical alias must be an available file in this reviewed library.")
			}
			id := scanText(alias, "id")
			if !quarantineFileID.MatchString(id) {
				return nil, quarantineChanged()
			}
			all[id] = quarantineFound{alias, actual, relative}
		}
	}
	if len(all) > 8 {
		return nil, api.Fail(413, "The catalogue aliases exceed this review limit.")
	}
	if len(all) == 0 {
		return nil, quarantineChanged()
	}
	files := make([]quarantineFound, 0, len(all))
	for _, found := range all {
		files = append(files, found)
	}
	slices.SortFunc(files, func(a, b quarantineFound) int {
		return quarantineCompareFileIDs(scanText(a.row, "id"), scanText(b.row, "id"))
	})
	return files, nil
}

func quarantineEntries(q recordingQueries, config librarycleanup.Configuration, files []quarantineFound) ([]librarycleanup.Entry, []quarantineFile, error) {
	entries := make([]librarycleanup.Entry, 0)
	facts := make([]quarantineFile, 0, len(files))
	paths := map[string]bool{}
	aliases, captions := 0, 0
	for _, file := range files {
		id := scanText(file.row, "id")
		held, err := cleanupExists(q, "SELECT 1 FROM media_file_availability WHERE file_id=? AND state<>'available'", id)
		if err != nil {
			return nil, nil, err
		}
		if held {
			return nil, nil, quarantineChanged()
		}
		protection, err := fileProtection(q, id, quarantinePhysical(file.identity), nil)
		if err != nil {
			return nil, nil, err
		}
		switch protection {
		case fileKept:
			return nil, nil, api.Fail(409, "Permanent protection prevents moving one of these files.")
		case fileKeepUnknown:
			return nil, nil, api.Fail(409, "File protection cannot be fully verified. Existing files are preserved.")
		}
		path := scanText(file.row, "path")
		if paths[path] {
			return nil, nil, api.Fail(409, "A source location has conflicting catalogue records.")
		}
		paths[path] = true
		slot := "main"
		if len(entries) != 0 {
			slot = "alias-" + strconv.Itoa(aliases)
			aliases++
		}
		entries = append(entries, librarycleanup.Entry{Slot: slot, FileID: id, SourceRelative: file.relative, Identity: file.identity})
		subs, err := scanRows(q, "SELECT * FROM subtitles WHERE file_id=? ORDER BY id", id)
		if err != nil {
			return nil, nil, err
		}
		for _, subtitle := range subs {
			path := scanText(subtitle, "path")
			if paths[path] {
				continue
			}
			identity, relative, err := inspectQuarantinePath(config.SourceRoot, path)
			if err != nil {
				return nil, nil, err
			}
			if identity.Device != file.identity.Device {
				return nil, nil, quarantineChanged()
			}
			paths[path] = true
			entries = append(entries, librarycleanup.Entry{Slot: "side-" + strconv.Itoa(captions), FileID: id, SourceRelative: relative, Identity: identity})
			captions++
		}
		n := 0
		for _, matching := range files {
			if matching.identity.Device == file.identity.Device && matching.identity.Inode == file.identity.Inode {
				n++
			}
		}
		view, err := quarantineBindingFacts(q, file.row, api.Number(file.identity.Size), n, len(subs), true)
		if err != nil {
			return nil, nil, err
		}
		facts = append(facts, view)
	}
	encoded, err := jsjson.Marshal(entries)
	if err != nil {
		return nil, nil, err
	}
	if len(entries) > 32 || len(encoded) > 54000 {
		return nil, nil, api.Fail(413, "The reviewed files and caption paths exceed this operation limit.")
	}
	return entries, facts, nil
}

func checkQuarantineEntries(q recordingQueries, config librarycleanup.Configuration, entries []librarycleanup.Entry, ids []string) error {
	links := make(map[[2]string]int, len(entries))
	set := scanStrings(ids)
	for _, entry := range entries {
		links[[2]string{entry.Identity.Device, entry.Identity.Inode}]++
		if !strings.HasPrefix(entry.Slot, "side-") {
			continue
		}
		shared, err := cleanupExists(q, "SELECT 1 FROM subtitles WHERE path=? AND file_id NOT IN (SELECT value FROM json_each(?)) LIMIT 1",
			filepath.Join(config.SourceRoot, entry.SourceRelative), set)
		if err != nil {
			return err
		}
		if shared {
			return api.Fail(409, "A caption file is also used by media outside this review.")
		}
	}
	for _, entry := range entries {
		if links[[2]string{entry.Identity.Device, entry.Identity.Inode}] != entry.Identity.Links {
			return api.Fail(409, "An unreviewed physical link protects one of these files.")
		}
	}
	return nil
}

func quarantineClaims(s *api.Scope, snapshot quarantineSnapshot, message string) error {
	for _, resource := range snapshot.resources() {
		conflict, err := s.ClaimConflict("lifecycle", resource)
		if err != nil {
			return err
		}
		if conflict {
			return api.Fail(409, message)
		}
	}
	return nil
}

func (c *libraryCleanup) populateQuarantineEvidence(q recordingQueries, snapshot *quarantineSnapshot, scopedEntries []librarycleanup.Entry) error {
	var err error
	snapshot.Bindings, err = c.quarantineBindings(q, snapshot.FileIDs)
	if err != nil {
		return err
	}
	snapshot.Keeps, err = quarantineKeptDigest(q)
	if err != nil {
		return err
	}
	snapshot.Scope, err = quarantineScopeOf(snapshot.LibraryID, scopedEntries, snapshot.FileIDs)
	if err != nil {
		return err
	}
	snapshot.Prior, err = quarantinePriorAvailability(q, snapshot.FileIDs)
	return err
}

func (c *libraryCleanup) planQuarantine(r *api.Request, ids []string, note string, checkConflicts bool) (snapshot quarantineSnapshot, err error) {
	unique := map[string]bool{}
	for _, id := range ids {
		if unique[id] {
			return snapshot, api.Fail(400, "Choose each catalogue file once.")
		}
		unique[id] = true
	}
	err = r.Read(func(s *api.Scope) error {
		if err := libraryLifecycleAdmin(s); err != nil {
			return err
		}
		rows := make([]media.Row, 0, len(ids))
		for _, id := range ids {
			row, err := firstRow(s, "SELECT * FROM files WHERE id=? AND source='library' AND present=1", id)
			if err != nil {
				return err
			}
			if row == nil {
				return api.Fail(404, "Library media is unavailable.")
			}
			rows = append(rows, row)
		}
		first := scanText(rows[0], "library_id")
		if first == "" || slices.ContainsFunc(rows, func(row media.Row) bool { return scanText(row, "library_id") != first }) {
			return api.Fail(409, "Review files from one configured library at a time.")
		}
		config, err := c.quarantineConfig(first)
		if err != nil {
			return err
		}
		found, err := quarantineAliases(s, config, rows)
		if err != nil {
			return err
		}
		files := make([]string, 0, len(found))
		for _, file := range found {
			files = append(files, scanText(file.row, "id"))
		}
		download, err := cleanupExists(s, "SELECT 1 FROM download_files WHERE file_id IN (SELECT value FROM json_each(?)) LIMIT 1", scanStrings(files))
		if err != nil {
			return err
		}
		if download {
			return api.Fail(409, "Download-client payloads and their retained provenance are excluded from filesystem actions.")
		}
		if err := quarantineActivity(s, files, s.Now()); err != nil {
			return err
		}
		entries, facts, err := quarantineEntries(s, config, found)
		if err != nil {
			return err
		}
		if err := checkQuarantineEntries(s, config, entries, files); err != nil {
			return err
		}
		snapshot = quarantineSnapshot{Action: "quarantine", LibraryID: first, Configuration: config.Identity, Files: facts, FileIDs: files, Entries: entries, Note: note}
		if err := c.populateQuarantineEvidence(s, &snapshot, entries); err != nil {
			return err
		}
		if checkConflicts {
			return quarantineClaims(s, snapshot, quarantineConflict)
		}
		return nil
	})
	return snapshot, err
}

func sameQuarantineEvidence(a, b any) bool {
	left, leftErr := jsjson.Marshal(a)
	right, rightErr := jsjson.Marshal(b)
	return leftErr == nil && rightErr == nil && bytes.Equal(left, right)
}

func quarantinePlace(observation librarycleanup.Observation) string {
	switch {
	case observation.Source == librarycleanup.Matches && observation.Staged == librarycleanup.Missing:
		return "original"
	case observation.Source == librarycleanup.Missing && observation.Staged == librarycleanup.Matches:
		return "staged"
	default:
		return "unknown"
	}
}

func (c *libraryCleanup) readOriginalQuarantine(r *api.Request, operation string) (snapshot quarantineSnapshot, err error) {
	err = r.Read(func(s *api.Scope) error {
		if err := libraryLifecycleAdmin(s); err != nil {
			return err
		}
		row, err := quarantineOperationRow(s, operation)
		if err != nil {
			return err
		}
		if row == nil || scanText(row, "action") != "quarantine" {
			return api.Fail(404, quarantineUnavailable)
		}
		snapshot, err = decodeQuarantineSnapshot(row)
		if err != nil {
			return err
		}
		if snapshot.Unmapped || !fileeffects.ValidID(snapshot.ItemID) || !slices.Contains(quarantineRetainedStates, scanText(row, "state")) {
			return api.Fail(409, "Nothing retained by this operation can be recovered exactly.")
		}
		snapshot.LibraryID = scanText(row, "library_id")
		return nil
	})
	return snapshot, err
}

func (c *libraryCleanup) planRecovery(r *api.Request, original quarantineSnapshot, operation, note string, config librarycleanup.Configuration, journal *librarycleanup.Journal) (snapshot quarantineSnapshot, err error) {
	if original.Configuration != config.Identity {
		return snapshot, api.Fail(409, quarantineReconcileFirst)
	}
	key := librarycleanup.ItemKey{OperationID: operation, ItemID: original.ItemID}
	check := func() error { return r.Read(libraryLifecycleAdmin) }
	observed, err := journal.Observe(key, check)
	if err != nil {
		return snapshot, err
	}
	items, err := journal.Items()
	if err != nil {
		return snapshot, err
	}
	index := slices.IndexFunc(items, func(item librarycleanup.Item) bool { return item.Intent.ItemKey == key })
	if index < 0 || !sameQuarantineEvidence(items[index].Intent.Entries, original.Entries) {
		return snapshot, quarantineChanged()
	}
	entries := items[index].Intent.Entries
	err = r.Read(func(s *api.Scope) error {
		if err := libraryLifecycleAdmin(s); err != nil {
			return err
		}
		ids := []string{}
		facts := []quarantineFile{}
		for _, id := range original.FileIDs {
			row, err := firstRow(s, "SELECT state FROM media_file_availability WHERE file_id=?", id)
			if err != nil {
				return err
			}
			if slices.Contains(quarantineRetainedStates, scanText(row, "state")) {
				ids = append(ids, id)
			}
		}
		if len(ids) == 0 {
			return api.Fail(409, "These files are not retained by this operation now.")
		}
		for _, fact := range original.Files {
			if slices.Contains(ids, fact.ID) {
				facts = append(facts, fact)
			}
		}
		kept := []librarycleanup.Entry{}
		for i, entry := range entries {
			if i >= len(observed) || observed[i].Slot != entry.Slot {
				return quarantineChanged()
			}
			switch quarantinePlace(observed[i]) {
			case "original":
				continue
			case "unknown":
				if observed[i].Source == librarycleanup.Changed || observed[i].Source == librarycleanup.Unsafe {
					return api.Fail(409, "An original location is occupied or changed. Nothing is replaced; existing files are preserved.")
				}
				return api.Fail(409, "A retained file changed or its location is uncertain. Review reconciliation first.")
			}
			if !journal.OriginalParent(entry.SourceRelative) {
				return api.Fail(409, "An original folder is missing or changed. Nothing is created or replaced.")
			}
			if !slices.Contains(ids, entry.FileID) {
				return api.Fail(409, "These files are not retained by this operation now.")
			}
			kept = append(kept, entry)
		}
		if len(kept) == 0 {
			return api.Fail(409, "Nothing retained by this operation needs recovery.")
		}
		snapshot = quarantineSnapshot{Action: "recover", LibraryID: config.LibraryID, Configuration: config.Identity, Files: facts,
			FileIDs: ids, Entries: kept, Note: note, From: &key, Observed: observed}
		return c.populateQuarantineEvidence(s, &snapshot, entries)
	})
	return snapshot, err
}
