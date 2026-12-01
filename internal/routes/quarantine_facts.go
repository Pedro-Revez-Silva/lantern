package routes

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/librarycleanup"
	"lantern/internal/media"
)

const quarantineReviewFields = "Check the library recovery review fields."
const quarantineReconcileFirst = "This library needs a reconciliation review before new file moves. Existing files and evidence are preserved."
const quarantineHeld = "Recovery storage is held by another server process or an unfinished file move. Nothing new can start until it is released; existing files and evidence are preserved."
const quarantineDisagrees = "The recovery journal does not contain this database’s saved position. Existing files and evidence are preserved; no automatic action is possible."

var quarantineFileID = regexp.MustCompile(`^[a-zA-Z0-9._:-]{1,200}$`)
var quarantineLibraryID = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$`)
var quarantineSDLDate = regexp.MustCompile(`^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$`)
var quarantineRetainedStates = []string{"quarantined", "partial", "unknown", "conflict"}

type quarantineFile struct {
	ID        string `json:"id"`
	TitleID   string `json:"titleId"`
	Title     string `json:"title"`
	Episode   any    `json:"episode"`
	LibraryID string `json:"libraryId"`
	Bytes     any    `json:"bytes"`
	Aliases   int    `json:"aliases"`
	Captions  int    `json:"captions"`
}

type quarantineScope struct {
	Kind      string `json:"kind"`
	ID        string `json:"id"`
	LibraryID string `json:"libraryId"`
	Device    string `json:"device,omitempty"`
	Inode     string `json:"inode,omitempty"`
}

func (scope quarantineScope) semantic() api.ClaimResource {
	return api.ClaimResource{Scope: scope.Kind, ID: scope.ID, LibraryID: scope.LibraryID, Device: scope.Device, Inode: scope.Inode}
}

func (scope quarantineScope) wire() *jsjson.Object {
	ordered := jsjson.NewObject()
	ordered.Set("kind", scope.Kind)
	ordered.Set("id", scope.ID)
	ordered.Set("libraryId", scope.LibraryID)
	if scope.Device != "" {
		ordered.Set("device", scope.Device)
		ordered.Set("inode", scope.Inode)
	}
	return ordered
}

type quarantinePrior struct {
	State   *string `json:"state"`
	Present int     `json:"present"`
}

type quarantineSnapshot struct {
	Action        string                       `json:"action"`
	LibraryID     string                       `json:"libraryId"`
	Configuration string                       `json:"configuration"`
	Files         []quarantineFile             `json:"files"`
	FileIDs       []string                     `json:"fileIds"`
	Entries       []librarycleanup.Entry       `json:"entries"`
	Bindings      string                       `json:"bindings"`
	Keeps         string                       `json:"keeps"`
	Note          string                       `json:"note"`
	Scope         []quarantineScope            `json:"scope"`
	Prior         map[string]quarantinePrior   `json:"prior"`
	From          *librarycleanup.ItemKey      `json:"from"`
	Observed      []librarycleanup.Observation `json:"observed"`
	ItemID        string                       `json:"itemId"`
	Unmapped      bool                         `json:"unmapped"`
}

func (snapshot quarantineSnapshot) resources() []api.ClaimResource {
	resources := make([]api.ClaimResource, 0, len(snapshot.Scope))
	for _, scope := range snapshot.Scope {
		resources = append(resources, scope.semantic())
	}
	return resources
}

func (snapshot quarantineSnapshot) wire() *jsjson.Object {
	value := jsjson.NewObject()
	value.Set("action", snapshot.Action)
	value.Set("libraryId", snapshot.LibraryID)
	value.Set("configuration", snapshot.Configuration)
	value.Set("files", snapshot.Files)
	value.Set("fileIds", snapshot.FileIDs)
	value.Set("entries", snapshot.Entries)
	value.Set("bindings", snapshot.Bindings)
	value.Set("keeps", snapshot.Keeps)
	value.Set("note", snapshot.Note)
	scope := make([]*jsjson.Object, 0, len(snapshot.Scope))
	for _, entry := range snapshot.Scope {
		scope = append(scope, entry.wire())
	}
	value.Set("scope", scope)
	prior := jsjson.NewObject()
	for _, id := range snapshot.FileIDs {
		prior.Set(id, snapshot.Prior[id])
	}
	value.Set("prior", prior)
	if snapshot.From != nil {
		value.Set("from", snapshot.From)
	}
	if snapshot.Observed != nil {
		value.Set("observed", snapshot.Observed)
	}
	if snapshot.ItemID != "" {
		value.Set("itemId", snapshot.ItemID)
	}
	if snapshot.Unmapped {
		value.Set("unmapped", true)
	}
	return value
}

func decodeQuarantineSnapshot(row media.Row) (quarantineSnapshot, error) {
	var snapshot quarantineSnapshot
	err := json.Unmarshal([]byte(scanText(row, "snapshot")), &snapshot)
	if err != nil {
		return snapshot, api.Fail(503, "Library recovery evidence is unreadable. Existing media and evidence are preserved.")
	}
	return snapshot, nil
}

func quarantineChanged() error {
	return api.Fail(409, "The reviewed files or protection changed. Review the current state again.")
}

func quarantineOperationRow(q recordingQueries, id string) (media.Row, error) {
	return firstRow(q, "SELECT * FROM media_quarantine_operations WHERE id=?", id)
}

func quarantineJournalRow(q recordingQueries, library string) (media.Row, error) {
	return firstRow(q, "SELECT * FROM media_quarantine_journals WHERE library_id=?", library)
}

func quarantineSetting(q recordingQueries, key string) (string, error) {
	row, err := firstRow(q, "SELECT value FROM settings WHERE key=?", key)
	return scanText(row, "value"), err
}

func quarantineWitness(row media.Row) librarycleanup.Head {
	if row == nil {
		return librarycleanup.EmptyHead()
	}
	return librarycleanup.Head{Sequence: scanInt(row, "sequence"), Hash: scanText(row, "hash")}
}

func quarantineScopeOf(library string, entries []librarycleanup.Entry, fileIDs []string) ([]quarantineScope, error) {
	scopes := make([]quarantineScope, 0, len(entries)+len(fileIDs))
	seen := map[quarantineScope]bool{}
	for _, entry := range entries {
		scope := quarantineScope{"file", entry.FileID, library, entry.Identity.Device, entry.Identity.Inode}
		if !seen[scope] {
			scopes = append(scopes, scope)
			seen[scope] = true
		}
	}
	for _, id := range fileIDs {
		scope := quarantineScope{Kind: "file", ID: id, LibraryID: library}
		if !seen[scope] {
			scopes = append(scopes, scope)
			seen[scope] = true
		}
	}
	if len(scopes) > 64 {
		return nil, api.Fail(413, "The reviewed files exceed this operation limit.")
	}
	return scopes, nil
}

func quarantinePriorAvailability(q recordingQueries, fileIDs []string) (map[string]quarantinePrior, error) {
	prior := make(map[string]quarantinePrior, len(fileIDs))
	for _, id := range fileIDs {
		row, err := firstRow(q, `SELECT f.present,a.state FROM files f LEFT JOIN media_file_availability a ON a.file_id=f.id WHERE f.id=?`, id)
		if err != nil {
			return nil, err
		}
		item := quarantinePrior{Present: scanInt(row, "present")}
		if state, ok := row["state"].Text(); ok {
			item.State = &state
		}
		prior[id] = item
	}
	return prior, nil
}

func quarantineKeptDigest(q recordingQueries) (string, error) {
	rows, err := consolidationRows(q, "SELECT scope,scope_id,kept,revision FROM media_keep_current ORDER BY scope,scope_id LIMIT 10001")
	if err != nil {
		return "", err
	}
	if len(rows) > 10000 {
		return "", api.Fail(413, "Protection evidence exceeds this review limit.")
	}
	return cleanupDigest(consolidationObjects(rows))
}

func (c *libraryCleanup) quarantineBindings(q recordingQueries, ids []string) (string, error) {
	set := scanStrings(ids)
	files, err := consolidationRows(q, "SELECT * FROM files WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id", set)
	if err != nil {
		return "", err
	}
	withoutPresence := make([]*jsjson.Object, 0, len(files))
	for _, file := range files {
		values := jsjson.NewObject()
		for _, name := range file.object.Keys() {
			if name != "present" {
				value, _ := file.object.Get(name)
				values.Set(name, value)
			}
		}
		withoutPresence = append(withoutPresence, values)
	}
	subtitles, err := consolidationRows(q, "SELECT * FROM subtitles WHERE file_id IN (SELECT value FROM json_each(?)) ORDER BY file_id,id", set)
	if err != nil {
		return "", err
	}
	var ranges any
	combined, err := cleanupHas(q, "combined_episode_sets")
	if err != nil {
		return "", err
	}
	if combined {
		sets, err := consolidationRows(q, "SELECT * FROM combined_episode_sets WHERE file_id IN (SELECT value FROM json_each(?)) ORDER BY id", set)
		if err != nil {
			return "", err
		}
		var segments []consolidationRow
		present, err := cleanupHas(q, "episode_file_segments")
		if err != nil {
			return "", err
		}
		if present {
			segments, err = consolidationRows(q, `SELECT s.* FROM episode_file_segments s JOIN combined_episode_sets c ON c.id=s.set_id
				WHERE c.file_id IN (SELECT value FROM json_each(?)) ORDER BY s.id`, set)
			if err != nil {
				return "", err
			}
		}
		ranges = struct {
			Sets     []*jsjson.Object `json:"sets"`
			Segments []*jsjson.Object `json:"segments"`
		}{consolidationObjects(sets), consolidationObjects(segments)}
	}
	return cleanupDigest(struct {
		Files     []*jsjson.Object `json:"files"`
		Subtitles []*jsjson.Object `json:"subtitles"`
		Ranges    any              `json:"ranges"`
		Options   string           `json:"options"`
	}{withoutPresence, consolidationObjects(subtitles), ranges, c.optionHash})
}

func quarantineActivity(q recordingQueries, ids []string, now int64) error {
	set := scanStrings(ids)
	partTable, err := cleanupHas(q, "episode_part_members")
	if err != nil {
		return err
	}
	if partTable {
		isJoined, err := cleanupExists(q, "SELECT 1 FROM episode_part_members WHERE file_id IN (SELECT value FROM json_each(?)) LIMIT 1", set)
		if err != nil {
			return err
		}
		if isJoined {
			return api.Fail(409, "One of these files is a reviewed part of a joined episode. Lifecycle actions on single parts are not supported; nothing was moved.")
		}
	}
	for _, guard := range []struct {
		table, sql, message string
		milliseconds        bool
	}{
		{"progress", "SELECT updated_at FROM progress WHERE title_id IN (SELECT title_id FROM files WHERE id IN (SELECT value FROM json_each(?)))", "Recent or unreadable viewing activity protects one of these items.", false},
		{"viewing_sessions", "SELECT updated_at FROM viewing_sessions WHERE title_id IN (SELECT title_id FROM files WHERE id IN (SELECT value FROM json_each(?)))", "Recent or unreadable viewing activity protects one of these items.", false},
		{"media_version_progress", "SELECT updated_at FROM media_version_progress WHERE file_id IN (SELECT value FROM json_each(?))", "Recent viewing activity protects one of these items.", true},
		{"episode_segment_progress", `SELECT p.updated_at FROM episode_segment_progress p JOIN episode_file_segments s ON s.id=p.segment_id
			JOIN combined_episode_sets c ON c.id=s.set_id WHERE c.file_id IN (SELECT value FROM json_each(?))`, "Recent range playback protects one of these items.", true},
	} {
		present, err := cleanupHas(q, guard.table)
		if err != nil {
			return err
		}
		if !present {
			continue
		}
		rows, err := scanRows(q, guard.sql, set)
		if err != nil {
			return err
		}
		for _, row := range rows {
			n, ok := row["updated_at"].JS().(float64)
			if !guard.milliseconds || !ok {
				text := api.JSString(row["updated_at"].JS())
				if quarantineSDLDate.MatchString(text) {
					text = strings.Replace(text, " ", "T", 1) + "Z"
				}
				n, ok = jsdate.Parse(text)
			}
			if !ok || n >= float64(now-6*60*60*1000) {
				return api.Fail(409, guard.message)
			}
		}
	}
	return nil
}

func quarantineBindingFacts(q recordingQueries, file media.Row, bytes any, aliases, captions int, exactEpisode bool) (quarantineFile, error) {
	title, err := firstRow(q, "SELECT id,name,sample FROM titles WHERE id=?", file["title_id"].JS())
	if err != nil {
		return quarantineFile{}, err
	}
	if title == nil {
		return quarantineFile{}, quarantineChanged()
	}
	if title["sample"].Truthy() {
		return quarantineFile{}, api.Fail(403, "Sample media is excluded from lifecycle actions.")
	}
	view := quarantineFile{ID: scanText(file, "id"), TitleID: scanText(title, "id"), Title: scanText(title, "name"),
		LibraryID: scanText(file, "library_id"), Bytes: bytes, Aliases: aliases, Captions: captions}
	if file["episode_id"].Truthy() {
		sql := "SELECT name,season,number FROM episodes WHERE id=?"
		args := []any{file["episode_id"].JS()}
		if exactEpisode {
			sql += " AND title_id=?"
			args = append(args, view.TitleID)
		}
		episode, err := firstRow(q, sql, args...)
		if err != nil {
			return quarantineFile{}, err
		}
		if episode != nil {
			view.Episode = fmt.Sprintf("S%s E%s · %s", api.JSString(episode["season"].JS()), api.JSString(episode["number"].JS()), scanText(episode, "name"))
		}
	}
	return view, nil
}

func (c *libraryCleanup) readJournal(r *api.Request, config librarycleanup.Configuration) (*librarycleanup.Journal, error) {
	var instance string
	var head librarycleanup.Head
	err := r.Read(func(s *api.Scope) error {
		if err := libraryLifecycleAdmin(s); err != nil {
			return err
		}
		var err error
		instance, err = quarantineSetting(s, "media_lifecycle_instance")
		if err != nil {
			return err
		}
		row, err := quarantineJournalRow(s, config.LibraryID)
		head = quarantineWitness(row)
		return err
	})
	if err != nil {
		return nil, err
	}
	journal, err := librarycleanup.OpenJournal(librarycleanup.JournalOptions{
		Root: config.Root, SourceRoot: config.SourceRoot, Instance: instance, Library: config.LibraryID,
		ProtectedRoots: config.ProtectedRoots, Witness: head,
	}, func() error { return r.Read(libraryLifecycleAdmin) })
	if err != nil {
		switch {
		case errors.Is(err, librarycleanup.ErrBusy):
			return nil, api.Fail(503, quarantineHeld)
		case errors.Is(err, librarycleanup.ErrWitness):
			return nil, api.Fail(503, quarantineDisagrees)
		default:
			var refusal *api.Error
			if errors.As(err, &refusal) {
				return nil, refusal
			}
			return nil, api.Fail(503, err.Error())
		}
	}
	return journal, nil
}

func quarantinePhysical(identity fileeffects.Identity) *arrFileProof {
	return &arrFileProof{Device: identity.Device, Inode: identity.Inode, Size: identity.Size, Mtime: identity.Mtime}
}
