package routes

import (
	"encoding/json"
	"errors"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"slices"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

const quarantinePage = 40
const quarantineListFields = "Check the library recovery list fields."
const quarantineQueryFields = "Check the library recovery query."

var quarantineOperationCursor = regexp.MustCompile(`^([0-9]{1,16}):([a-f0-9]{32})$`)
var quarantineProbeSize = regexp.MustCompile(`^[0-9]{1,20}$`)

type quarantineList[T any] struct {
	LibraryID  string  `json:"libraryId"`
	Items      []T     `json:"items"`
	NextCursor *string `json:"nextCursor"`
}

type quarantineCandidate struct {
	ID       string `json:"id"`
	TitleID  string `json:"titleId"`
	Title    string `json:"title"`
	Episode  any    `json:"episode"`
	Bytes    any    `json:"bytes"`
	Aliases  int    `json:"aliases"`
	Captions int    `json:"captions"`
	Kept     bool   `json:"kept"`
}

type quarantineOperationFile struct {
	quarantineFile
	State string `json:"state"`
}

type quarantineEntryCounts struct {
	Total    int                  `json:"total"`
	Moved    int                  `json:"moved"`
	Original int                  `json:"original"`
	Unknown  int                  `json:"unknown"`
	Removed  jsjson.Optional[int] `json:"removed"`
	Retained jsjson.Optional[int] `json:"retained"`
}

type quarantineOperation struct {
	ID              string                    `json:"id"`
	Action          string                    `json:"action"`
	LibraryID       string                    `json:"libraryId"`
	State           string                    `json:"state"`
	Files           []quarantineOperationFile `json:"files"`
	Entries         quarantineEntryCounts     `json:"entries"`
	FromOperationID *string                   `json:"fromOperationId"`
	Message         string                    `json:"message"`
	CreatedAt       any                       `json:"createdAt"`
	UpdatedAt       any                       `json:"updatedAt"`
	InProgress      bool                      `json:"inProgress"`
	Recoverable     bool                      `json:"recoverable"`
	Unmapped        bool                      `json:"unmapped"`
	PurgeEligibleAt jsjson.Optional[any]      `json:"purgeEligibleAt"`
	Purgeable       jsjson.Optional[bool]     `json:"purgeable"`
}

func (c *libraryCleanup) quarantineLibrary(r *api.Request) (library string, cursor *string, err error) {
	entries := r.SearchPairs()
	for _, entry := range entries {
		switch {
		case entry[0] == "library" && library == "":
			library = entry[1]
		case entry[0] == "cursor" && cursor == nil:
			text := entry[1]
			cursor = &text
		default:
			return "", nil, api.Fail(400, quarantineQueryFields)
		}
	}
	if len(entries) != 1 && len(entries) != 2 || !quarantineLibraryID.MatchString(library) || len(r.SearchValues("library")) != 1 {
		return "", nil, api.Fail(400, quarantineQueryFields)
	}
	for _, entry := range c.media.Resolve().Libraries {
		if entry.ID == library {
			return library, cursor, nil
		}
	}
	return "", nil, api.Fail(404, "Library recovery is unavailable.")
}

func (c *libraryCleanup) quarantineCandidates(r *api.Request) (api.Response, error) {
	library, cursor, err := c.quarantineLibrary(r)
	if err != nil {
		return api.Response{}, err
	}
	if cursor != nil && !quarantineFileID.MatchString(*cursor) {
		return api.Response{}, api.Fail(400, quarantineListFields)
	}
	view := quarantineList[quarantineCandidate]{LibraryID: library, Items: []quarantineCandidate{}}
	err = r.Read(func(s *api.Scope) error {
		if err := libraryLifecycleAdmin(s); err != nil {
			return err
		}
		query := `SELECT f.* FROM files f JOIN titles t ON t.id=f.title_id
			WHERE f.library_id=? AND f.source='library' AND f.present=1 AND COALESCE(t.sample,0)=0
			AND NOT EXISTS (SELECT 1 FROM media_file_availability a WHERE a.file_id=f.id AND a.state<>'available')
			AND NOT EXISTS (SELECT 1 FROM download_files d WHERE d.file_id=f.id)`
		args := []any{library}
		if cursor != nil {
			query += " AND f.id>?"
			args = append(args, *cursor)
		}
		rows, err := scanRows(s, query+" ORDER BY f.id LIMIT 41", args...)
		if err != nil {
			return err
		}
		for _, file := range rows[:min(quarantinePage, len(rows))] {
			id := scanText(file, "id")
			size, err := firstRow(s, "SELECT size FROM library_probes WHERE path=?", file["path"].JS())
			if err != nil {
				return err
			}
			var bytes any
			text := api.JSString(size["size"].JS())
			if quarantineProbeSize.MatchString(text) {
				bytes = api.Number(text)
			}
			var aliases, captions int
			if err := s.QueryRow(`SELECT COUNT(DISTINCT other.file_id) FROM catalogued_file_identities mine
				JOIN catalogued_file_identities other ON other.device=mine.device AND other.inode=mine.inode
				JOIN files f ON f.id=other.file_id AND f.present=1 WHERE mine.file_id=?`, id).Scan(&aliases); err != nil {
				return err
			}
			if err := s.QueryRow("SELECT COUNT(*) FROM subtitles WHERE file_id=?", id).Scan(&captions); err != nil {
				return err
			}
			facts, err := quarantineBindingFacts(s, file, bytes, max(1, aliases), captions, false)
			if err != nil {
				return err
			}
			kept, err := filePermanentlyKept(s, id, nil)
			if err != nil {
				return err
			}
			view.Items = append(view.Items, quarantineCandidate{facts.ID, facts.TitleID, facts.Title, facts.Episode, facts.Bytes, facts.Aliases, facts.Captions, kept})
		}
		if len(rows) > quarantinePage {
			view.NextCursor = &view.Items[len(view.Items)-1].ID
		}
		return nil
	})
	return purgeResponse(200, view, err)
}

func quarantineCurrent(q recordingQueries, id string) (media.Row, error) {
	return firstRow(q, `SELECT a.state,a.operation_id,o.action,o.snapshot FROM media_file_availability a
		LEFT JOIN media_quarantine_operations o ON o.id=a.operation_id WHERE a.file_id=?`, id)
}

func refersToQuarantine(row media.Row, id string) bool {
	var snapshot struct {
		From *struct {
			OperationID string `json:"operationId"`
		} `json:"from"`
	}
	return json.Unmarshal([]byte(scanText(row, "snapshot")), &snapshot) == nil &&
		snapshot.From != nil && snapshot.From.OperationID == id
}

func (c *libraryCleanup) quarantineOperationOf(s *api.Scope, row media.Row, purgeFields bool) (quarantineOperation, error) {
	id, action := scanText(row, "id"), scanText(row, "action")
	view := quarantineOperation{ID: id, Action: action, LibraryID: scanText(row, "library_id"), State: scanText(row, "state"),
		Message: scanText(row, "message"), CreatedAt: row["created_at"].JS(), UpdatedAt: row["updated_at"].JS(),
		Files: []quarantineOperationFile{}, InProgress: c.executing("", id)}
	snapshot, err := decodeQuarantineSnapshot(row)
	if err != nil {
		return view, err
	}
	view.Unmapped = snapshot.Unmapped
	if snapshot.From != nil {
		view.FromOperationID = &snapshot.From.OperationID
	}
	raw := scanText(row, "result")
	if raw == "" {
		raw = "{}"
	}
	var result quarantineResult
	if json.Unmarshal([]byte(raw), &result) != nil {
		return view, api.Fail(503, "Library recovery evidence is unreadable. Existing media and evidence are preserved.")
	}
	view.Entries.Total = len(snapshot.Entries)
	if (action == "recover" && len(result.Entries) != 0) || snapshot.Entries == nil {
		view.Entries.Total = len(result.Entries)
	}
	var removed, retained int
	for _, entry := range result.Entries {
		switch entry.Place {
		case "staged":
			if action == "quarantine" {
				view.Entries.Moved++
			}
			retained++
		case "original":
			view.Entries.Original++
			if action == "recover" {
				view.Entries.Moved++
			}
		case "unknown":
			view.Entries.Unknown++
		case "removed":
			removed++
		}
	}
	if action == "purge" {
		view.Entries.Original = 0
		view.Entries.Removed, view.Entries.Retained = jsjson.Some(removed), jsjson.Some(retained)
	}
	recoverable := action == "quarantine" && !snapshot.Unmapped && !view.InProgress && slices.Contains(quarantineRetainedStates, view.State)
	current := map[string]media.Row{}
	for _, file := range snapshot.FileIDs {
		row, err := quarantineCurrent(s, file)
		if err != nil {
			return view, err
		}
		current[file] = row
		if recoverable {
			state, operation, kind := scanText(row, "state"), scanText(row, "operation_id"), scanText(row, "action")
			if state != "" && state != "available" && state != "pending" &&
				(operation == id || (kind == "recover" || kind == "purge" && state == "quarantined") && refersToQuarantine(row, id)) {
				view.Recoverable = true
			}
		}
	}
	for _, file := range snapshot.Files {
		state := "unknown"
		if row, exists := current[file.ID]; exists {
			state = scanText(row, "state")
			if state == "" {
				state = "available"
			}
		}
		view.Files = append(view.Files, quarantineOperationFile{file, state})
	}
	if purgeFields && action == "quarantine" {
		err = c.operationPurgeFields(s, &view, current)
	}
	return view, err
}

func (c *libraryCleanup) operationPurgeFields(s *api.Scope, view *quarantineOperation, current map[string]media.Row) error {
	if view.State != "quarantined" {
		view.Purgeable, view.PurgeEligibleAt = jsjson.Some(false), jsjson.Some[any](nil)
		return nil
	}
	policy, err := quarantinePurgePolicyRow(s)
	if err != nil {
		return err
	}
	row, err := firstRow(s, "SELECT MAX(at) at FROM media_quarantine_audit WHERE operation_id=?", view.ID)
	if err != nil {
		return err
	}
	var time any
	if !row["at"].IsNull() {
		time = api.Number(row["at"].JS()) + api.Number(policy["dwell_ms"].JS())
	}
	view.PurgeEligibleAt = jsjson.Some(time)
	can := false
	if eligibleAt, ok := time.(float64); ok && !view.InProgress && scanText(policy, "state") == "active" && float64(s.Now()) >= eligibleAt {
		eligible, err := lifecycleEligible(s, scanText(policy, "profile_id"), scanText(policy, "account_id"))
		if err != nil {
			return err
		}
		owned, remaining := true, false
		for _, file := range view.Files {
			row := current[file.ID]
			state := scanText(row, "state")
			if scanText(row, "operation_id") == view.ID {
				owned = owned && state == "quarantined"
			} else {
				owned = owned && scanText(row, "action") == "purge" &&
					slices.Contains([]string{"quarantined", "partially-purged", "purged"}, state) && refersToQuarantine(row, view.ID)
			}
			remaining = remaining || file.State != "purged"
		}
		can = eligible && owned && remaining
	}
	view.Purgeable = jsjson.Some(can)
	return nil
}

type quarantineReceiptDTO struct {
	Operation    quarantineOperation `json:"operation"`
	Replayed     bool                `json:"replayed"`
	CurrentState string              `json:"currentState"`
}

func (c *libraryCleanup) quarantineReceipt(r *api.Request, id string, replay bool) (api.Response, error) {
	var out quarantineReceiptDTO
	err := r.Read(func(s *api.Scope) error {
		if err := libraryLifecycleAdmin(s); err != nil {
			return err
		}
		row, err := quarantineOperationRow(s, id)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(404, quarantineUnavailable)
		}
		operation, err := c.quarantineOperationOf(s, row, false)
		out = quarantineReceiptDTO{operation, replay, operation.State}
		return err
	})
	return purgeResponse(200, out, err)
}

func (c *libraryCleanup) quarantineOperationRead(r *api.Request, id string) (api.Response, error) {
	if r.SearchSize() != 0 {
		return api.Response{}, api.Fail(400, quarantineQueryFields)
	}
	var view quarantineOperation
	err := r.Read(func(s *api.Scope) error {
		if err := libraryLifecycleAdmin(s); err != nil {
			return err
		}
		row, err := quarantineOperationRow(s, id)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(404, quarantineUnavailable)
		}
		view, err = c.quarantineOperationOf(s, row, true)
		return err
	})
	return purgeResponse(200, view, err)
}

func (c *libraryCleanup) quarantineOperations(r *api.Request) (api.Response, error) {
	library, cursor, err := c.quarantineLibrary(r)
	if err != nil {
		return api.Response{}, err
	}
	query := "SELECT * FROM media_quarantine_operations WHERE library_id=?"
	args := []any{library}
	if cursor != nil && *cursor != "" {
		match := quarantineOperationCursor.FindStringSubmatch(*cursor)
		if match == nil {
			return api.Response{}, api.Fail(400, quarantineListFields)
		}
		at := api.Number(match[1])
		query += " AND (created_at<? OR (created_at=? AND id<?))"
		args = append(args, at, at, match[2])
	}
	view := quarantineList[quarantineOperation]{LibraryID: library, Items: []quarantineOperation{}}
	err = r.Read(func(s *api.Scope) error {
		if err := libraryLifecycleAdmin(s); err != nil {
			return err
		}
		rows, err := scanRows(s, query+" ORDER BY created_at DESC,id DESC LIMIT 41", args...)
		if err != nil {
			return err
		}
		for _, row := range rows[:min(quarantinePage, len(rows))] {
			operation, err := c.quarantineOperationOf(s, row, true)
			if err != nil {
				return err
			}
			view.Items = append(view.Items, operation)
		}
		if len(rows) > quarantinePage {
			last := view.Items[len(view.Items)-1]
			next := api.JSString(last.CreatedAt) + ":" + last.ID
			view.NextCursor = &next
		}
		return nil
	})
	return purgeResponse(200, view, err)
}

type quarantineLibraryStatus struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Retained int    `json:"retained"`
	State    string `json:"state"`
	Message  string `json:"message"`
}

type quarantinePurgePolicy struct {
	State     string  `json:"state"`
	Revision  int64   `json:"revision"`
	DwellDays float64 `json:"dwellDays"`
	ChangedAt any     `json:"changedAt"`
	Reason    any     `json:"reason"`
}

func quarantinePurgePolicyRow(q recordingQueries) (media.Row, error) {
	row, err := firstRow(q, "SELECT * FROM media_purge_policy WHERE id='library'")
	if err == nil && row == nil {
		err = api.Fail(503, "Permanent removal settings are unavailable.")
	}
	return row, err
}

func (c *libraryCleanup) quarantineStatus(r *api.Request) (api.Response, error) {
	if r.SearchSize() != 0 {
		return api.Response{}, api.Fail(400, quarantineQueryFields)
	}
	policy, err := c.readPolicy(r)
	if err != nil {
		return api.Response{}, err
	}
	view := struct {
		Policy             lifecyclePolicy           `json:"policy"`
		Libraries          []quarantineLibraryStatus `json:"libraries"`
		EnableExplanation  string                    `json:"enableExplanation"`
		DisableExplanation string                    `json:"disableExplanation"`
		Purge              quarantinePurgePolicy     `json:"purge"`
	}{policy, []quarantineLibraryStatus{}, libraryPolicyEnable, libraryPolicyDisable, quarantinePurgePolicy{}}
	libraries := c.media.Resolve().Libraries
	for _, library := range libraries {
		status, err := c.quarantineLibraryStatus(r, library)
		if err != nil {
			return api.Response{}, err
		}
		view.Libraries = append(view.Libraries, status)
	}
	err = r.Read(func(s *api.Scope) error {
		if err := libraryLifecycleAdmin(s); err != nil {
			return err
		}
		row, err := quarantinePurgePolicyRow(s)
		if err != nil {
			return err
		}
		view.Purge = quarantinePurgePolicy{scanText(row, "state"), policyRevision(row), math.Floor(api.Number(row["dwell_ms"].JS())/86400000 + 0.5), row["updated_at"].JS(), row["reason"].JS()}
		return nil
	})
	return purgeResponse(200, view, err)
}

func (c *libraryCleanup) quarantineLibraryStatus(r *api.Request, library media.Library) (quarantineLibraryStatus, error) {
	status := quarantineLibraryStatus{ID: library.ID, Name: library.Name}
	if err := r.Read(func(s *api.Scope) error {
		if err := libraryLifecycleAdmin(s); err != nil {
			return err
		}
		return s.QueryRow(`SELECT COUNT(*) FROM media_file_availability a JOIN files f ON f.id=a.file_id
			WHERE f.library_id=? AND a.state<>'available'`, library.ID).Scan(&status.Retained)
	}); err != nil {
		return status, err
	}
	if library.Quarantine == "" {
		status.State, status.Message = "read-only", "Read-only for Lantern. No private recovery storage is configured."
		return status, nil
	}
	config, err := c.quarantineConfig(library.ID)
	if err != nil {
		status.State, status.Message = "unavailable", "Recovery storage is unavailable now."
		var failure *api.Error
		if errors.As(err, &failure) {
			status.Message = failure.Message
		}
		return status, nil
	}
	var reasons []string
	err = r.Read(func(s *api.Scope) error {
		var err error
		reasons, err = c.quarantineReconcileReasons(s, library.ID, config.Identity)
		if err != nil {
			return err
		}
		rows, err := scanRows(s, "SELECT * FROM media_quarantine_operations WHERE library_id=? AND state='unknown'", library.ID)
		if err != nil {
			return err
		}
		for _, row := range rows {
			pending, err := quarantineNeedsReview(s, row)
			if err != nil {
				return err
			}
			if pending {
				reasons = append(reasons, "unknown-operation")
				break
			}
		}
		witness, err := quarantineJournalRow(s, library.ID)
		if err != nil {
			return err
		}
		if witness == nil {
			info, err := os.Lstat(filepath.Join(config.Root, "journal-v1.jsonl"))
			if err == nil && info.Size() > 0 {
				reasons = append(reasons, "journal-ahead")
			}
		}
		return nil
	})
	if err != nil {
		return status, err
	}
	switch {
	case c.executing(library.ID, ""):
		status.State, status.Message = "busy", "A recovery action is in progress."
	case len(reasons) == 1 && reasons[0] == "unknown-operation":
		status.State, status.Message = "reconcile", "Some retained files need reconciliation. Other exact files remain reviewable."
	case len(reasons) > 0:
		status.State, status.Message = "reconcile", "Review reconciliation before new file moves."
	default:
		status.State, status.Message = "ready", "Ready for reviewed actions."
	}
	return status, nil
}
