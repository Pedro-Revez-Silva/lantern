package routes

import (
	"bytes"
	"encoding/json"
	"errors"
	"slices"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/recordingcleanup"
)

const purgeExplanation = "Permanently delete the media used only by these hidden recordings. This cannot be undone: neither recovery nor a backup restore brings the deleted media back. Media shared with any other recording, trim or capture is kept. Recording details, history, saved positions and episode links stay and are marked as removed. Freed space is not promised."
const purgeContinueExplanation = "Remove what an earlier, incomplete removal kept: media that was in use, not yet attempted or moved to private removal storage. Anything whose result could not be confirmed stays preserved and is never retried. This cannot be undone."

type purgeReviewSelection struct {
	ID        string `json:"id"`
	Revision  int64  `json:"revision"`
	Operation string `json:"operationId"`
}

type purgeRecordingEvidence struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	Revision  int64  `json:"revision"`
	Operation any    `json:"operationId"`
	HiddenAt  any    `json:"hiddenAt"`
	Source    string `json:"source"`
	Keep      string `json:"keep"`
	Storage   string `json:"storage"`
}

type purgePolicyEvidence struct {
	Revision  int64 `json:"revision"`
	Lifecycle int64 `json:"lifecycle"`
}

type purgeSnapshot struct {
	Kind       string                   `json:"kind"`
	Recordings []purgeRecordingEvidence `json:"recordings"`
	Graph      string                   `json:"graph"`
	Removable  int                      `json:"removable"`
	Shared     int                      `json:"shared"`
	Policy     purgePolicyEvidence      `json:"policy"`
	Bytes      int64                    `json:"bytes"`
}

type purgeContinueSnapshot struct {
	Kind       string              `json:"kind"`
	From       string              `json:"from"`
	Candidates string              `json:"candidates"`
	Removable  int                 `json:"removable"`
	Policy     purgePolicyEvidence `json:"policy"`
	Bytes      int64               `json:"bytes"`
}

type purgeReviewItem struct {
	RecordingID string `json:"recordingId"`
	Title       string `json:"title"`
	Revision    int64  `json:"revision"`
}

type purgeReviewCounts struct {
	Removable int   `json:"removable"`
	Shared    int   `json:"shared"`
	Bytes     int64 `json:"bytes"`
}

type purgeReviewView struct {
	ID          string            `json:"id"`
	Action      string            `json:"action"`
	Operation   *string           `json:"operationId"`
	Digest      string            `json:"digest"`
	ExpiresAt   int64             `json:"expiresAt"`
	Items       []purgeReviewItem `json:"items"`
	Counts      purgeReviewCounts `json:"counts"`
	Findings    []string          `json:"findings"`
	Note        string            `json:"note"`
	Explanation string            `json:"explanation"`
}

func purgeSource(q recordingQueries, row media.Row) (string, error) {
	fragments, err := firstRow(q, "SELECT COUNT(*) n,MAX(f.rowid) last FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=?", row["id"].JS())
	if err != nil {
		return "", err
	}
	return cleanupDigest([]any{
		row["profile_id"].JS(), row["channel_id"].JS(), row["state"].JS(), row["ends_at"].JS(),
		row["lease_owner"].JS(), row["master"].JS(), fragments["n"].JS(), fragments["last"].JS(),
	})
}

func (c *recordingCleanup) purgeEvidence(q recordingQueries, row media.Row, current lifecycleMedia) (purgeRecordingEvidence, error) {
	id := scanText(row, "id")
	source, err := purgeSource(q, row)
	if err != nil {
		return purgeRecordingEvidence{}, err
	}
	keeps, _, err := lifecycleRecordingKeeps(q, id)
	if err != nil {
		return purgeRecordingEvidence{}, err
	}
	keep, err := cleanupDigest(keeps)
	if err != nil {
		return purgeRecordingEvidence{}, err
	}
	storage, err := c.archiveFingerprint(q)
	if err != nil {
		return purgeRecordingEvidence{}, err
	}
	return purgeRecordingEvidence{id, scanText(row, "title"), current.Revision, current.Operation, current.Changed, source, keep, storage}, nil
}

func purgeGraph(q recordingcleanup.Queries, ids []string) (recordingcleanup.PurgeGraph, error) {
	graph, err := recordingcleanup.PurgeCandidates(q, ids)
	if err != nil {
		err = api.Fail(503, "Recording media references are unreadable. Nothing was changed.")
	}
	return graph, err
}

func (c *recordingCleanup) checkPurgePolicy(q recordingQueries, row media.Row) (purgePolicyEvidence, error) {
	if err := checkStoredPurgeDwell(row); err != nil {
		return purgePolicyEvidence{}, err
	}
	reasons, err := c.purgePolicyReasons(q, row)
	if err != nil {
		return purgePolicyEvidence{}, err
	}
	if len(reasons) > 0 {
		return purgePolicyEvidence{}, purgeRefusal(reasons...)
	}
	life, err := c.purgeLifecycleRevision(q)
	return purgePolicyEvidence{policyRevision(row), life}, err
}

func (c *recordingCleanup) initialPurgeSnapshot(s *api.Scope, selection []purgeReviewSelection, claims bool) (purgeSnapshot, []string, error) {
	out := purgeSnapshot{Kind: "purge", Recordings: []purgeRecordingEvidence{}}
	policy, err := purgePolicyRow(s)
	if err != nil {
		return out, nil, err
	}
	out.Policy, err = c.checkPurgePolicy(s, policy)
	if err != nil {
		return out, nil, err
	}
	if len(selection) == 0 || len(selection) > 8 {
		return out, nil, api.Fail(503, "This review is unavailable.")
	}
	ids := make([]string, 0, len(selection))
	for _, item := range selection {
		row, err := lifecycleRecordingRow(s, item.ID)
		if err != nil {
			return out, nil, err
		}
		current, err := purgeAvailability(s, item.ID)
		if err != nil {
			return out, nil, err
		}
		if current.Revision != item.Revision || current.Operation != item.Operation {
			return out, nil, api.Fail(409, "This recording’s media state changed. Review the current state again.")
		}
		reasons, _, _, err := c.purgeRecordingReasons(s, row, current, policy, claims)
		if err != nil {
			return out, nil, err
		}
		if len(reasons) != 0 {
			return out, nil, purgeRefusal(reasons...)
		}
		evidence, err := c.purgeEvidence(s, row, current)
		if err != nil {
			return out, nil, err
		}
		out.Recordings = append(out.Recordings, evidence)
		ids = append(ids, item.ID)
	}
	graph, err := purgeGraph(s, ids)
	if err != nil {
		return out, nil, err
	}
	out.Removable, out.Shared = len(graph.Exclusive), len(graph.Shared)
	out.Graph, err = cleanupDigest([][]string{graph.Exclusive, graph.Shared})
	return out, graph.Exclusive, err
}

func rootPurgeOperation(q recordingQueries, op string) (media.Row, error) {
	for n := 0; n <= 64; n++ {
		row, err := purgeOperationRow(q, op)
		if err != nil {
			return nil, err
		}
		if row == nil {
			break
		}
		op = scanText(row, "from_operation_id")
		if op == "" {
			return row, nil
		}
	}
	return nil, api.Fail(404, "This operation is unavailable.")
}

func purgeReturnTouched(q recordingQueries, op string) (bool, error) {
	has, err := cleanupHas(q, "recording_purge_returns")
	if err != nil || !has {
		return false, err
	}
	return cleanupExists(q, `SELECT 1 FROM recording_purge_returns r JOIN recording_purge_return_progress p ON p.return_id=r.id
		WHERE r.operation_id=?`, op)
}

func continuationPurgeCandidates(q recordingQueries, op string) ([]media.Row, error) {
	order := []string{}
	latest := map[string]media.Row{}
	for n := 0; n <= 64; n++ {
		rows, err := purgeOperationAssets(q, op)
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			hash := scanText(row, "hash")
			if _, ok := latest[hash]; !ok {
				order = append(order, hash)
			}
			latest[hash] = row
		}
		next, err := firstRow(q, `SELECT o.id FROM recording_purge_operations o JOIN recording_purge_progress p ON p.operation_id=o.id
			WHERE o.from_operation_id=? AND p.state<>'running' ORDER BY o.created_at DESC,o.id LIMIT 1`, op)
		if err != nil {
			return nil, err
		}
		if next == nil {
			break
		}
		op = scanText(next, "id")
	}
	candidates := []media.Row{}
	for _, hash := range order {
		r := latest[hash]
		if slices.Contains([]string{"retained", "in-use", "staged", "pending"}, scanText(r, "outcome")) {
			candidates = append(candidates, r)
		}
	}
	return candidates, nil
}

func purgeContinuationMembers(q recordingQueries, op string) (string, []media.Row, error) {
	root, err := rootPurgeOperation(q, op)
	if err != nil {
		return "", nil, err
	}
	id := scanText(root, "id")
	items, err := purgeOperationItems(q, id)
	return id, items, err
}

func purgeContinuationBlock(q recordingQueries, root string, items []media.Row) (string, error) {
	touched, err := purgeReturnTouched(q, root)
	if err != nil {
		return "", err
	}
	if touched {
		return "other-operation", nil
	}
	for _, item := range items {
		id := scanText(item, "recording_id")
		current, err := purgeAvailability(q, id)
		if err != nil {
			return "", err
		}
		if current.State != "purged" || current.Operation != root {
			return "other-operation", nil
		}
		_, kept, err := lifecycleRecordingKeeps(q, id)
		if err != nil {
			return "", err
		}
		if kept {
			return "kept", nil
		}
	}
	return "", nil
}

func canContinuePurge(q recordingQueries, op string) (bool, error) {
	root, items, err := purgeContinuationMembers(q, op)
	if err != nil {
		return false, err
	}
	reason, err := purgeContinuationBlock(q, root, items)
	if err != nil || reason != "" {
		return false, err
	}
	rows, err := continuationPurgeCandidates(q, op)
	if err != nil || len(rows) == 0 {
		return false, err
	}
	running, err := cleanupExists(q, `SELECT 1 FROM recording_purge_operations o JOIN recording_purge_progress p ON p.operation_id=o.id
		WHERE o.from_operation_id=? AND p.state='running'`, op)
	return !running, err
}

func (c *recordingCleanup) continuationPurgeSnapshot(s *api.Scope, op string, claims bool) (purgeContinueSnapshot, []media.Row, []string, error) {
	out := purgeContinueSnapshot{Kind: "continue", From: op}
	policy, err := purgePolicyRow(s)
	if err != nil {
		return out, nil, nil, err
	}
	out.Policy, err = c.checkPurgePolicy(s, policy)
	if err != nil {
		return out, nil, nil, err
	}
	reconcile, err := c.purgeReconcileStatus(s)
	if err != nil {
		return out, nil, nil, err
	}
	if reconcile.Required {
		return out, nil, nil, purgeRefusal("reconcile-required")
	}
	root, items, err := purgeContinuationMembers(s, op)
	if err != nil {
		return out, nil, nil, err
	}
	progress, err := purgeProgress(s, op)
	if err != nil {
		return out, nil, nil, err
	}
	if !slices.Contains([]string{"partial", "not-moved", "unknown"}, progress) {
		return out, nil, nil, api.Fail(409, "Only an incomplete removal can be continued.")
	}
	blocked, err := purgeContinuationBlock(s, root, items)
	if err != nil {
		return out, nil, nil, err
	}
	if blocked != "" {
		return out, nil, nil, purgeRefusal(blocked)
	}
	ids := make([]string, 0, len(items))
	for _, item := range items {
		id := scanText(item, "recording_id")
		if claims {
			conflict, err := s.ClaimConflict("lifecycle", api.RecordingScope(id))
			if err != nil {
				return out, nil, nil, err
			}
			if conflict {
				return out, nil, nil, purgeRefusal("in-use")
			}
		}
		ids = append(ids, id)
	}
	rows, err := continuationPurgeCandidates(s, op)
	if err != nil {
		return out, nil, nil, err
	}
	if len(rows) == 0 {
		return out, nil, nil, api.Fail(409, "Nothing removable remains for this operation.")
	}
	data := make([][]any, 0, len(rows))
	for _, row := range rows {
		data = append(data, []any{row["hash"].JS(), row["outcome"].JS(), row["operation_id"].JS()})
		out.Bytes += int64(api.Number(row["bytes"].JS()))
	}
	out.Removable = len(rows)
	out.Candidates, err = cleanupDigest(data)
	return out, rows, ids, err
}

func purgeReviewNote(input *jsjson.Object, required int) (string, error) {
	note := ""
	value, exists := input.Get("note")
	if exists {
		var ok bool
		note, ok = cleanupNote(value)
		if !ok {
			return "", api.Fail(400, purgeFields)
		}
		required++
	}
	if input.Len() != required {
		return "", api.Fail(400, purgeFields)
	}
	return jsstring.WellFormed(note), nil
}

func parsePurgeSelection(value any) ([]purgeReviewSelection, error) {
	items, ok := value.([]any)
	if !ok || len(items) == 0 || len(items) > 8 {
		return nil, api.Fail(400, purgeFields)
	}
	out := make([]purgeReviewSelection, 0, len(items))
	set := map[string]bool{}
	for _, item := range items {
		obj, ok := item.(*jsjson.Object)
		if !ok || obj.Len() != 3 {
			return nil, api.Fail(400, purgeFields)
		}
		id, idOK := cleanupIdentity(cleanupField(obj, "id"))
		revision, revisionOK := cleanupRevision(cleanupField(obj, "revision"))
		op, opOK := cleanupIdentity(cleanupField(obj, "operationId"))
		if !idOK || !revisionOK || revision == 0 || !opOK {
			return nil, api.Fail(400, purgeFields)
		}
		if set[id] {
			return nil, api.Fail(400, "Choose each recording only once.")
		}
		set[id] = true
		out = append(out, purgeReviewSelection{id, revision, op})
	}
	return out, nil
}

func freshPurgeReview(action, note string, from *string, explanation string) purgeReviewView {
	return purgeReviewView{Action: action, Note: note, Operation: from, Explanation: explanation,
		Items: []purgeReviewItem{}, Findings: []string{}}
}

func createPurgeReview(w *api.Writing, view *purgeReviewView, snapshot any) error {
	if err := recordingAdmin(&w.Scope); err != nil {
		return err
	}
	if err := purgePendingReviews(w); err != nil {
		return err
	}
	serialized, err := jsjson.Marshal(snapshot)
	if err != nil {
		return err
	}
	key, at := newID(), w.Now()
	evidence := struct {
		Key      string  `json:"key"`
		Action   string  `json:"action"`
		Actor    string  `json:"actor"`
		Account  string  `json:"account"`
		From     *string `json:"from"`
		Snapshot string  `json:"snapshot"`
		Note     string  `json:"note"`
		At       int64   `json:"at"`
	}{key, view.Action, w.Profile.ID, w.Profile.AccountID, view.Operation, string(serialized), view.Note, at}
	digest, err := cleanupDigest(evidence)
	if err != nil {
		return err
	}
	view.ID, view.Digest, view.ExpiresAt = key, digest, at+recordingCleanupReviewMs
	_, err = w.Exec("INSERT INTO recording_purge_reviews VALUES (?,?,?,?,?,?,?,?,?,?,NULL,NULL)", key, view.Action, w.Profile.ID, w.Profile.AccountID, view.Operation, string(serialized), digest, view.Note, at, view.ExpiresAt)
	return err
}

func (c *recordingCleanup) previewPurge(r *api.Request, action string, input any) (api.Response, error) {
	obj, ok := input.(*jsjson.Object)
	if !ok {
		return api.Response{}, api.Fail(400, purgeFields)
	}
	note, err := purgeReviewNote(obj, 1)
	if err != nil {
		return api.Response{}, err
	}
	if action == "continue" {
		op, ok := cleanupIdentity(cleanupField(obj, "operationId"))
		if !ok {
			return api.Response{}, api.Fail(400, purgeFields)
		}
		return c.previewPurgeContinuation(r, op, note)
	}
	selection, err := parsePurgeSelection(cleanupField(obj, "items"))
	if err != nil {
		return api.Response{}, err
	}
	if err := c.settlePurgePolicy(r); err != nil {
		return api.Response{}, err
	}
	if err := r.Read(func(s *api.Scope) error {
		policy, err := purgePolicyRow(s)
		if err == nil && policy == nil {
			err = purgeRefusal("policy-off")
		}
		return err
	}); err != nil {
		return api.Response{}, err
	}
	box, err := c.openPurgeArchive(r)
	if err != nil {
		return api.Response{}, err
	}
	defer box.Close()
	if err := c.assertPurgeJournalsKnown(r, box); err != nil {
		return api.Response{}, err
	}
	var snapshot purgeSnapshot
	var hashes []string
	if err := r.Read(func(s *api.Scope) error {
		var err error
		snapshot, hashes, err = c.initialPurgeSnapshot(s, selection, true)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	for _, hash := range hashes {
		blocks, _ := box.PublishedBytes(hash)
		snapshot.Bytes += blocks
	}
	view := freshPurgeReview(action, note, nil, purgeExplanation)
	err = r.Write(func(w *api.Writing) error {
		again, _, err := c.initialPurgeSnapshot(&w.Scope, selection, true)
		if err != nil {
			return err
		}
		again.Bytes = snapshot.Bytes
		if !slices.Equal(again.Recordings, snapshot.Recordings) || again.Graph != snapshot.Graph || again.Policy != snapshot.Policy {
			return api.Fail(409, "This recording or its shared media changed while the review was prepared. Review again.")
		}
		snapshot = again
		return createPurgeReview(w, &view, snapshot)
	})
	if err != nil {
		return api.Response{}, err
	}
	view.Counts = purgeReviewCounts{snapshot.Removable, snapshot.Shared, snapshot.Bytes}
	for _, item := range snapshot.Recordings {
		view.Items = append(view.Items, purgeReviewItem{item.ID, item.Title, item.Revision})
	}
	return purgeResponse(201, view, nil)
}

func (c *recordingCleanup) previewPurgeContinuation(r *api.Request, op, note string) (api.Response, error) {
	if err := r.Read(func(s *api.Scope) error {
		row, err := purgeOperationRow(s, op)
		if err == nil && row == nil {
			err = api.Fail(404, "This operation is unavailable.")
		}
		return err
	}); err != nil {
		return api.Response{}, err
	}
	if err := c.settlePurgePolicy(r); err != nil {
		return api.Response{}, err
	}
	view := freshPurgeReview("continue", note, &op, purgeContinueExplanation)
	var snapshot purgeContinueSnapshot
	err := r.Write(func(w *api.Writing) error {
		var err error
		snapshot, _, _, err = c.continuationPurgeSnapshot(&w.Scope, op, true)
		if err != nil {
			return err
		}
		return createPurgeReview(w, &view, snapshot)
	})
	if err != nil {
		return api.Response{}, err
	}
	view.Counts = purgeReviewCounts{Removable: snapshot.Removable, Bytes: snapshot.Bytes}
	return purgeResponse(201, view, nil)
}

func loadPurgeReview(s *api.Scope, action, id, digest string) (media.Row, error) {
	if err := recordingAdmin(s); err != nil {
		return nil, err
	}
	review, err := orphanOptionalRow(s, "recording_purge_reviews", `SELECT * FROM recording_purge_reviews
		WHERE id=? AND action=? AND profile_id=? AND account_id=?`, id, action, s.Profile.ID, s.Profile.AccountID)
	if err != nil {
		return nil, err
	}
	if review == nil {
		return nil, api.Fail(404, "This review is unavailable.")
	}
	if review["digest"].JS() != digest {
		return nil, api.Fail(409, "This review changed. Review the current state again.")
	}
	return review, nil
}

func checkedPurgeReview(s *api.Scope, action, id, digest string) (media.Row, error) {
	review, err := loadPurgeReview(s, action, id, digest)
	if err != nil {
		return nil, err
	}
	if review["confirmed_at"].JS() != nil {
		return nil, purgeReplay{scanText(review, "operation_id")}
	}
	if api.Number(review["expires_at"].JS()) <= float64(s.Now()) {
		return nil, api.Fail(409, "This review expired. Review again.")
	}
	return review, nil
}

type purgeReplay struct{ operation string }

func (purgeReplay) Error() string { return "recording removal review replay" }

func exactPurgeReview(current any, stored string) (bool, error) {
	encoded, err := jsjson.Marshal(current)
	return bytes.Equal(encoded, []byte(stored)), err
}

func readPurgeReviewSnapshot(serial string, dst any) error {
	decoder := json.NewDecoder(bytes.NewBufferString(serial))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(dst); err != nil || !json.Valid([]byte(serial)) {
		return api.Fail(503, "This review is unavailable.")
	}
	return nil
}

func (c *recordingCleanup) openPurgeArchive(r *api.Request) (*recordingcleanup.Archive, error) {
	var identity string
	if err := r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		if c.root == "" {
			return purgeRefusal("storage-unconfigured")
		}
		var err error
		identity, err = orphanArchiveID(s, c.root)
		return err
	}); err != nil {
		return nil, err
	}
	options := c.media
	options.RecordingsRoot = c.root
	if err := media.CheckRecordingArchiveLocation(options); err != nil {
		var refused *media.Refusal
		if errors.As(err, &refused) {
			return nil, api.Fail(refused.Status, refused.Message)
		}
		return nil, err
	}

	archive, err := recordingcleanup.LockArchive(c.root, identity, true)
	if errors.Is(err, recordingcleanup.ErrArchiveBusy) {
		return nil, api.Fail(409, "The recording archive is being backed up or maintained, or a removal helper is still running. Try again after it finishes. Nothing was changed.")
	}
	if err != nil {
		return nil, orphanArchiveError(err)
	}
	if err := archive.CheckStorage(); err != nil {
		archive.Close()
		return nil, orphanArchiveError(err)
	}
	if _, err := archive.OpenLayout(false); err != nil {
		archive.Close()
		return nil, orphanArchiveError(err)
	}
	return archive, nil
}
