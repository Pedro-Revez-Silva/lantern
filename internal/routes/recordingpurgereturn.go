package routes

import (
	"errors"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/recordingcleanup"
)

const returnFields = "Check the recording return fields."
const returnExplanation = "Put the media that an incomplete removal moved into private storage back where it was, unchanged. Nothing is deleted, copied or overwritten, and nothing comes back if any required media was removed. The recordings return to their earlier hidden state; recover them separately to play them again. Removal stays as it is set."
const returnRestoreExplanation = "This backup predates the earlier hide. Put the intact kept media back unchanged, then leave the recordings hidden under this review. Recover them separately to play them. No media is removed, copied or overwritten, and removal settings stay as they are."

var returnReasonText = map[string]string{
	"storage-unconfigured": "Recording storage is not configured.",
	"reconcile-required":   "The recording archive must be reconciled first.",
	"not-purged":           "This recording is not held by an incomplete removal.",
	"running":              "A removal or return of this media is still running.",
	"removed":              "Some of this media was already permanently removed, so it cannot be returned.",
	"unconfirmed":          "Some of this media could not be confirmed or was missing, so it cannot be returned.",
	"incomplete":           "Not every media item these recordings need is still present.",
	"conflict":             "A different file already uses the place of a kept media item. Everything was preserved.",
	"no-prior-hide":        "The earlier hidden state of this recording is unknown.",
	"not-finished":         purgeReasonText["not-finished"],
	"trim-pending":         purgeReasonText["trim-pending"],
	"in-use":               purgeReasonText["in-use"],
}

type returnDenial struct{ reasons []string }

func (d returnDenial) Error() string {
	messages := []string{}
	for _, r := range d.reasons {
		if !slices.Contains(messages, returnReasonText[r]) {
			messages = append(messages, returnReasonText[r])
		}
	}
	return "This media cannot be returned now. " + strings.Join(messages, " ") + " Nothing was changed."
}

func returnDenied(reasons ...string) error { return returnDenial{reasons} }

func returnHTTPError(err error) error {
	var denied returnDenial
	if errors.As(err, &denied) {
		return api.Fail(409, denied.Error())
	}
	return err
}

type returnPrior struct {
	State     any `json:"state"`
	Operation any `json:"operation"`
}

type returnRecordingEvidence struct {
	ID        string      `json:"id"`
	Title     string      `json:"title"`
	Revision  int64       `json:"revision"`
	Operation string      `json:"operationId"`
	Prior     returnPrior `json:"prior"`
	Source    string      `json:"source"`
}

type returnFacts struct {
	Root       string                         `json:"root"`
	Archive    string                         `json:"archive"`
	Storage    string                         `json:"storage"`
	Chain      [][2]string                    `json:"chain"`
	Rows       string                         `json:"rows"`
	Recordings []returnRecordingEvidence      `json:"recordings"`
	Required   []string                       `json:"required"`
	Items      []recordingcleanup.JournalItem `json:"items"`
}

type returnRecording struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

type returnPlanItem struct {
	recordingcleanup.ReturnItem
	Published *fileeffects.Identity `json:"published"`
	Bytes     int64                 `json:"bytes"`
}

type returnSnapshot struct {
	Kind       string                `json:"kind"`
	Root       string                `json:"root"`
	Facts      string                `json:"facts"`
	Recordings []returnRecording     `json:"recordings"`
	Plan       []returnPlanItem      `json:"plan"`
	Present    string                `json:"present"`
	Required   int                   `json:"required"`
	Rehide     jsjson.Optional[bool] `json:"rehideAfterRestore"`
}

func purgeReturnRow(q recordingQueries, id string) (media.Row, error) {
	return orphanOptionalRow(q, "recording_purge_returns", "SELECT * FROM recording_purge_returns WHERE id=?", id)
}

func purgeReturnVersion(q recordingQueries) error {
	version, err := firstRow(q, "SELECT value FROM settings WHERE key='recording_purge_return_schema'")
	if err == nil && version != nil && version["value"].JS() != "1" {
		return api.Fail(503, "Recording return data was written by a different Lantern version. Nothing was changed.")
	}
	return err
}

func purgeReturnChain(q recordingQueries, root string) ([]string, error) {
	out, queue := []string{}, []string{root}
	seen := map[string]bool{}
	for len(queue) > 0 {
		id := queue[0]
		queue = queue[1:]
		if seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, id)
		if len(out) > 64 {
			return nil, api.Fail(503, "This removal has too many continuations to review here.")
		}
		rows, err := scanRows(q, "SELECT id FROM recording_purge_operations WHERE from_operation_id=? ORDER BY created_at,id", id)
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			queue = append(queue, scanText(row, "id"))
		}
	}
	return out, nil
}

func returnFragmentHashes(q recordingQueries, recording string) ([]string, bool, error) {
	rows, err := scanRows(q, `SELECT f.asset,f.init_asset,f.key_asset FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=?`, recording)
	if err != nil || len(rows) == 0 {
		return nil, false, err
	}
	hashes := []string{}
	seen := map[string]bool{}
	for _, row := range rows {
		for _, key := range []string{"asset", "init_asset", "key_asset"} {
			raw := row[key].JS()
			if raw == nil {
				continue
			}
			hash, ok := raw.(string)
			if !ok || !fileeffects.ValidHash(hash) {
				return nil, false, nil
			}
			if !seen[hash] {
				hashes = append(hashes, hash)
				seen[hash] = true
			}
		}
	}
	return hashes, true, nil
}

func (c *recordingCleanup) returnChainFacts(s *api.Scope, root string, claims bool) (returnFacts, error) {
	out := returnFacts{Root: root, Chain: [][2]string{}, Recordings: []returnRecordingEvidence{}, Items: []recordingcleanup.JournalItem{}, Required: []string{}}
	reasons := []string{}
	if c.root == "" {
		reasons = append(reasons, "storage-unconfigured")
	}
	reconcile, err := c.purgeReconcileStatus(s)
	if err != nil {
		return out, err
	}
	if reconcile.Required {
		reasons = append(reasons, "reconcile-required")
	}
	row, err := purgeOperationRow(s, root)
	if err != nil {
		return out, err
	}
	if row == nil || scanText(row, "from_operation_id") != "" {
		return out, returnDenied("not-purged")
	}
	chain, err := purgeReturnChain(s, root)
	if err != nil {
		return out, err
	}
	var running bool
	var assets []media.Row
	for _, id := range chain {
		progress, err := purgeProgress(s, id)
		if err != nil {
			return out, err
		}
		out.Chain = append(out.Chain, [2]string{id, progress})
		running = running || progress == "running" || progress == "interrupted" || c.activePurge(id)
		rows, err := purgeOperationAssets(s, id)
		if err != nil {
			return out, err
		}
		assets = append(assets, rows...)
	}
	exists, err := cleanupHas(s, "recording_purge_return_progress")
	if err != nil {
		return out, err
	}
	if exists {
		returns, err := scanRows(s, `SELECT r.id,p.state FROM recording_purge_returns r JOIN recording_purge_return_progress p ON p.return_id=r.id
			WHERE r.operation_id=? ORDER BY r.created_at,r.id`, root)
		if err != nil {
			return out, err
		}
		for _, row := range returns {
			state := scanText(row, "state")
			running = running || state == "running" || state == "interrupted" || c.activePurge(scanText(row, "id"))
		}
	}
	if running {
		reasons = append(reasons, "running")
	}
	var removed, unknown bool
	for _, asset := range assets {
		switch scanText(asset, "outcome") {
		case "removed":
			removed = true
		case "unknown", "missing", "pending":
			unknown = true
		}
	}
	if removed {
		reasons = append(reasons, "removed")
	}
	if unknown {
		reasons = append(reasons, "unconfirmed")
	}
	items, err := purgeOperationItems(s, root)
	if err != nil {
		return out, err
	}
	if len(items) == 0 {
		reasons = append(reasons, "not-purged")
	}
	required := map[string]bool{}
	for _, item := range items {
		id := scanText(item, "recording_id")
		recording, err := firstRow(s, "SELECT * FROM dvr_recordings WHERE id=?", id)
		if err != nil {
			return out, err
		}
		if recording == nil {
			reasons = append(reasons, "not-purged")
			continue
		}
		current, err := purgeAvailability(s, id)
		if err != nil {
			return out, err
		}
		if current.State != "purged" || current.Operation != root {
			reasons = append(reasons, "not-purged")
		}
		if !purgeFinished(recording) {
			reasons = append(reasons, "not-finished")
		}
		pending, err := lifecycleTrimPending(s, id)
		if err != nil {
			return out, err
		}
		if pending {
			reasons = append(reasons, "trim-pending")
		}
		if claims {
			conflict, err := s.ClaimConflict("lifecycle", api.RecordingScope(id))
			if err != nil {
				return out, err
			}
			if conflict {
				reasons = append(reasons, "in-use")
			}
		}
		prior := returnPrior{item["prior_state"].JS(), item["prior_operation_id"].JS()}
		ownHide, err := lifecycleOwnHide(s, prior.Operation)
		if err != nil {
			return out, err
		}
		if !(prior.State == "hidden" && ownHide) && !(scanText(row, "action") == "adopted" && prior.State == "available") {
			reasons = append(reasons, "no-prior-hide")
		}
		hashes, valid, err := returnFragmentHashes(s, id)
		if err != nil {
			return out, err
		}
		hasMedia, err := lifecycleContainsMedia(s, recording)
		if err != nil {
			return out, err
		}
		if !valid || !hasMedia {
			reasons = append(reasons, "incomplete")
		}
		for _, hash := range hashes {
			required[hash] = true
		}
		source, err := purgeSource(s, recording)
		if err != nil {
			return out, err
		}
		operation, _ := current.Operation.(string)
		out.Recordings = append(out.Recordings, returnRecordingEvidence{id, scanText(recording, "title"), current.Revision, operation, prior, source})
	}
	if len(reasons) != 0 {
		return out, returnDenied(reasons...)
	}
	out.Archive, err = orphanArchiveID(s, c.root)
	if err != nil {
		return out, err
	}
	out.Storage, err = c.archiveFingerprint(s)
	if err != nil {
		return out, err
	}
	copies := map[string]recordingcleanup.JournalItem{}
	data := make([][]any, 0, len(assets))
	for _, row := range assets {
		data = append(data, []any{row["operation_id"].JS(), row["ordinal"].JS(), row["hash"].JS(), row["outcome"].JS(), row["owner"].JS(), row["item_id"].JS(), row["identity"].JS()})
		if scanText(row, "owner") == "" || scanText(row, "item_id") == "" {
			continue
		}
		item, ok := purgePrivateItem(row, "item_id")
		if !ok {
			return out, returnDenied("unconfirmed")
		}
		key := item.Owner + "/" + item.Item
		if previous, exists := copies[key]; exists && previous != item {
			return out, returnDenied("unconfirmed")
		}
		copies[key] = item
	}
	for hash := range required {
		out.Required = append(out.Required, hash)
	}
	slices.Sort(out.Required)
	for _, item := range copies {
		out.Items = append(out.Items, item)
	}
	slices.SortFunc(out.Items, func(a, b recordingcleanup.JournalItem) int {
		return strings.Compare(a.Hash+"/"+a.Owner+"/"+a.Item, b.Hash+"/"+b.Owner+"/"+b.Item)
	})
	out.Rows, err = cleanupDigest(data)
	return out, err
}

func (c *recordingCleanup) makeReturnSnapshot(facts returnFacts, archive *recordingcleanup.Archive, verify bool) (returnSnapshot, error) {
	out := returnSnapshot{Kind: "return", Root: facts.Root, Recordings: []returnRecording{}, Plan: []returnPlanItem{}, Required: len(facts.Required)}
	covered := map[string]bool{}
	primary := map[string]*fileeffects.Identity{}
	for _, item := range facts.Items {
		observed := archive.ObserveReturn(item)
		if observed == "unknown" {
			return out, returnDenied("unconfirmed")
		}
		plan := returnPlanItem{ReturnItem: recordingcleanup.ReturnItem{JournalItem: item}}
		if observed != "returned" {
			bytes, err := archive.SlotBytes(item)
			if err != nil {
				return out, returnDenied("unconfirmed")
			}
			plan.Bytes = bytes
			if verify {
				slot, err := archive.InspectSlot(item)
				if err != nil || slot.State != "ok" {
					return out, returnDenied("unconfirmed")
				}
			}
		}
		switch observed {
		case "returned":
			plan.Action, plan.Published = "in-place", &item.Identity
		case "staged":
			plan.Action, plan.Published = "move", nil
			if first := primary[item.Hash]; first != nil {
				plan.Action, plan.Published = "matching", first
			} else {
				primary[item.Hash] = &item.Identity
			}
		case "occupied":
			identity, err := archive.PublishedIdentity(item.Hash)
			if err != nil || identity == nil {
				return out, returnDenied("conflict")
			}
			if verify {
				file, err := archive.InspectAsset(item.Hash, identity)
				if err != nil || file.State != "ok" {
					return out, returnDenied("conflict")
				}
			}
			plan.Action, plan.Published = "matching", identity
		}
		covered[item.Hash] = true
		out.Plan = append(out.Plan, plan)
	}
	present := [][2]any{}
	for _, hash := range facts.Required {
		if covered[hash] {
			continue
		}
		identity, err := archive.PublishedIdentity(hash)
		if err != nil || identity == nil {
			return out, returnDenied("incomplete")
		}
		present = append(present, [2]any{hash, identity})
	}
	for _, row := range facts.Recordings {
		out.Recordings = append(out.Recordings, returnRecording{row.ID, row.Title})
		if row.Prior.State == "available" {
			out.Rehide = jsjson.Some(true)
		}
	}
	var err error
	out.Facts, err = cleanupDigest(facts)
	if err != nil {
		return out, err
	}
	out.Present, err = cleanupDigest(present)
	return out, err
}

func (c *recordingCleanup) returnAvailability(s *api.Scope, id string, current lifecycleMedia) (*purgeReturnAvailability, error) {
	out := &purgeReturnAvailability{Reasons: []string{}}
	row, err := orphanOptionalRow(s, "recording_purge_returns", `SELECT r.* FROM recording_purge_returns r
		JOIN recording_purge_return_recordings i ON i.return_id=r.id WHERE i.recording_id=? ORDER BY r.created_at DESC,r.id DESC LIMIT 1`, id)
	if err != nil {
		return nil, err
	}
	if row != nil {
		out.Latest, err = c.purgeReturnDTO(s, row)
		if err != nil {
			return nil, err
		}
	}
	op, _ := current.Operation.(string)
	if current.State != "purged" || op == "" {
		out.Reasons = append(out.Reasons, "not-purged")
		return out, nil
	}
	_, err = c.returnChainFacts(s, op, true)
	var denial returnDenial
	var failure *api.Error
	switch {
	case err == nil:
		out.CanReview = true
	case errors.As(err, &denial):
		for _, reason := range denial.reasons {
			if !slices.Contains(out.Reasons, reason) {
				out.Reasons = append(out.Reasons, reason)
			}
		}
	case errors.As(err, &failure):
		out.Reasons = append(out.Reasons, "unconfirmed")
	default:
		return nil, err
	}
	return out, nil
}

type purgeReturnCounts struct {
	Items        int64 `json:"items"`
	Returned     int64 `json:"returned"`
	Matching     int64 `json:"matching"`
	InPlace      int64 `json:"inPlace"`
	Staged       int64 `json:"staged"`
	InUse        int64 `json:"inUse"`
	Conflict     int64 `json:"conflict"`
	Unknown      int64 `json:"unknown"`
	StillPrivate int64 `json:"stillPrivate"`
	PrivateBytes int64 `json:"privateBytes"`
}

type purgeReturnReceipt struct {
	Return   *purgeReturnView `json:"return"`
	Replayed bool             `json:"replayed"`
}

type purgeReturnView struct {
	ID          string                   `json:"id"`
	OperationID string                   `json:"operationId"`
	CreatedAt   any                      `json:"createdAt"`
	Note        string                   `json:"note"`
	State       string                   `json:"state"`
	Active      bool                     `json:"active"`
	Recordings  []purgeOperationItemView `json:"recordings"`
	Counts      purgeReturnCounts        `json:"counts"`
}

func purgeReturnItems(q recordingQueries, id string) ([]media.Row, error) {
	return scanRows(q, "SELECT * FROM recording_purge_return_items WHERE return_id=? ORDER BY ordinal", id)
}

func purgeReturnRecordings(q recordingQueries, id string) ([]media.Row, error) {
	return scanRows(q, "SELECT * FROM recording_purge_return_recordings WHERE return_id=? ORDER BY ordinal", id)
}

func (c *recordingCleanup) purgeReturnDTO(q recordingQueries, row media.Row) (*purgeReturnView, error) {
	id := scanText(row, "id")
	progress, err := firstRow(q, "SELECT state FROM recording_purge_return_progress WHERE return_id=?", id)
	if err != nil {
		return nil, err
	}
	state := "interrupted"
	if progress != nil {
		state = scanText(progress, "state")
	}
	out := &purgeReturnView{id, scanText(row, "operation_id"), row["created_at"].JS(), scanText(row, "note"), state, c.activePurge(id),
		[]purgeOperationItemView{}, purgeReturnCounts{}}
	assets, err := purgeReturnItems(q, id)
	if err != nil {
		return nil, err
	}
	for _, asset := range assets {
		out.Counts.Items++
		switch outcome := scanText(asset, "outcome"); outcome {
		case "returned":
			out.Counts.Returned++
		case "in-place":
			out.Counts.InPlace++
		default:
			switch outcome {
			case "matching":
				out.Counts.Matching++
			case "pending", "staged":
				out.Counts.Staged++
			case "in-use":
				out.Counts.InUse++
			case "conflict":
				out.Counts.Conflict++
			default:
				out.Counts.Unknown++
			}
			out.Counts.StillPrivate++
			out.Counts.PrivateBytes += int64(api.Number(asset["bytes"].JS()))
		}
	}
	rows, err := scanRows(q, `SELECT i.recording_id,r.title FROM recording_purge_return_recordings i LEFT JOIN dvr_recordings r
		ON r.id=i.recording_id WHERE i.return_id=? ORDER BY i.ordinal`, id)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		item := purgeOperationItemView{scanText(row, "recording_id"), "Unknown recording", "purged"}
		if row["title"].JS() != nil {
			current, err := purgeAvailability(q, item.RecordingID)
			if err != nil {
				return nil, err
			}
			item.Title, item.Current = scanText(row, "title"), current.State
		}
		out.Recordings = append(out.Recordings, item)
	}
	return out, nil
}

func (c *recordingCleanup) purgeReturnReceipt(r *api.Request, id string, replayed, confirm bool) (api.Response, error) {
	var out *purgeReturnView
	err := r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		row, err := purgeReturnRow(s, id)
		if err != nil {
			return err
		}
		if row == nil {
			if confirm {
				return api.Fail(503, "This receipt is unavailable.")
			}
			return api.Fail(404, "This return is unavailable.")
		}
		out, err = c.purgeReturnDTO(s, row)
		return err
	})
	if confirm {
		return purgeResponse(200, purgeReturnReceipt{out, replayed}, err)
	}
	return purgeResponse(200, out, err)
}

type returnReviewItem struct {
	RecordingID string `json:"recordingId"`
	Title       string `json:"title"`
}

type returnReviewCounts struct {
	Move     int `json:"move"`
	Matching int `json:"matching"`
	InPlace  int `json:"inPlace"`
	Required int `json:"required"`
}

type returnReviewView struct {
	ID          string             `json:"id"`
	Operation   string             `json:"operationId"`
	Digest      string             `json:"digest"`
	ExpiresAt   int64              `json:"expiresAt"`
	Items       []returnReviewItem `json:"items"`
	Counts      returnReviewCounts `json:"counts"`
	Note        string             `json:"note"`
	Explanation string             `json:"explanation"`
}

func (c *recordingCleanup) previewPurgeReturn(r *api.Request, input any) (api.Response, error) {
	obj, ok := input.(*jsjson.Object)
	if !ok {
		return api.Response{}, api.Fail(400, returnFields)
	}
	op, ok := cleanupIdentity(cleanupField(obj, "operationId"))
	note, err := purgeReviewNote(obj, 1)
	if err != nil || !ok {
		return api.Response{}, api.Fail(400, returnFields)
	}
	var facts returnFacts
	err = r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		row, err := purgeOperationRow(s, op)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(404, "This operation is unavailable.")
		}
		if err := purgeReturnVersion(s); err != nil {
			return err
		}
		facts, err = c.returnChainFacts(s, op, true)
		return returnHTTPError(err)
	})
	if err != nil {
		return api.Response{}, err
	}
	archive, err := c.openPurgeArchive(r)
	if err != nil {
		return api.Response{}, err
	}
	defer archive.Close()
	if err := c.assertPurgeJournalsKnown(r, archive); err != nil {
		return api.Response{}, err
	}
	snapshot, err := c.makeReturnSnapshot(facts, archive, true)
	if err != nil {
		return api.Response{}, returnHTTPError(err)
	}
	view := returnReviewView{Operation: op, Note: note, Items: []returnReviewItem{},
		Counts: returnReviewCounts{Required: snapshot.Required}, Explanation: returnExplanation}
	for _, item := range snapshot.Recordings {
		view.Items = append(view.Items, returnReviewItem{item.ID, item.Title})
	}
	for _, item := range snapshot.Plan {
		switch item.Action {
		case "move":
			view.Counts.Move++
		case "matching":
			view.Counts.Matching++
		case "in-place":
			view.Counts.InPlace++
		}
	}
	if rehide, _ := snapshot.Rehide.Get(); rehide {
		view.Explanation = returnRestoreExplanation
	}
	err = r.Write(func(w *api.Writing) error {
		if err := recordingAdmin(&w.Scope); err != nil {
			return err
		}
		facts, err := c.returnChainFacts(&w.Scope, op, true)
		if err != nil {
			return returnHTTPError(err)
		}
		digest, err := cleanupDigest(facts)
		if err != nil {
			return err
		}
		if digest != snapshot.Facts {
			return api.Fail(409, "This removal or its recordings changed while the review was prepared. Review again.")
		}
		return createReturnReview(w, &view, snapshot)
	})
	return purgeResponse(201, view, err)
}

func createReturnReview(w *api.Writing, view *returnReviewView, snapshot returnSnapshot) error {
	at := w.Now()
	if _, err := w.Exec("DELETE FROM recording_purge_return_reviews WHERE confirmed_at IS NULL AND expires_at<=?", at); err != nil {
		return err
	}
	var pending int
	if err := w.QueryRow("SELECT COUNT(*) FROM recording_purge_return_reviews WHERE profile_id=? AND confirmed_at IS NULL", w.Profile.ID).Scan(&pending); err != nil {
		return err
	}
	if pending >= 20 {
		return api.Fail(429, "Finish or wait for an existing return review before creating another.")
	}
	serial, err := jsjson.Marshal(snapshot)
	if err != nil {
		return err
	}
	key := newID()
	evidence := jsjson.NewObject()
	evidence.Set("key", key)
	evidence.Set("action", "return")
	evidence.Set("actor", w.Profile.ID)
	evidence.Set("account", w.Profile.AccountID)
	evidence.Set("root", view.Operation)
	evidence.Set("snapshot", string(serial))
	evidence.Set("note", view.Note)
	evidence.Set("at", at)
	view.ID, view.ExpiresAt = key, at+recordingCleanupReviewMs
	view.Digest, err = cleanupDigest(evidence)
	if err != nil {
		return err
	}
	_, err = w.Exec("INSERT INTO recording_purge_return_reviews VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL)",
		key, w.Profile.ID, w.Profile.AccountID, view.Operation, string(serial), view.Digest, view.Note, at, view.ExpiresAt)
	return err
}
