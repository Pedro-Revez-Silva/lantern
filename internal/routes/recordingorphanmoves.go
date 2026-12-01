package routes

import (
	"errors"
	"os"
	"slices"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/recordingcleanup"
)

const orphanStagePath = "manage/recording-orphans/stage-previews"
const orphanRecoveryPath = "manage/recording-orphans/recovery-previews"
const orphanStageExplanation = "These exact media files are not used by any recording, have not changed for at least 24 hours and are owned by no worker. Staging moves each one unchanged into private archive storage with the native no-clobber helper. Nothing is deleted; each file can be returned through a reviewed recovery. The disk space stays in use."
const orphanRecoverExplanation = "Recovery moves these exact private files back to their original published names unchanged. A different file already at a name is never overwritten. When an identical file is already published, the private copy stays in private storage and keeps using disk space."
const orphanMoveChanged = "A reviewed media file changed. Review again. Nothing was changed."

var orphanMoveReasonText = map[string]string{
	"policy-off":                 "Orphan staging is off.",
	"policy-paused":              "Orphan staging is paused because its administrator, the archive or recording media actions changed. It never resumes on its own; review turning it on again.",
	"lifecycle-off":              orphanPurgeReasonText["lifecycle-off"],
	"server-draining":            orphanPurgeReasonText["server-draining"],
	"storage-unconfigured":       orphanPurgeReasonText["storage-unconfigured"],
	"reconcile-required":         "The archive needs an orphan reconciliation first.",
	"removal-reconcile-required": orphanPurgeReasonText["removal-reconcile-required"],
}

var orphanMoveAssetText = map[string]string{
	"missing":             "No published file has this id.",
	"foreign-entry":       "The file is not a single ordinary archive file.",
	"changed":             "The file changed while it was checked.",
	"oversized":           orphanPurgeItemReasonText["oversized"],
	"content-mismatch":    "The file contents do not match its id.",
	"recent":              "The file changed within the last 24 hours.",
	"clock-unknown":       orphanPurgeItemReasonText["clock-unknown"],
	"referenced":          orphanPurgeItemReasonText["referenced"],
	"purged-reference":    orphanPurgeItemReasonText["purged-reference"],
	"reference-unknown":   orphanPurgeItemReasonText["reference-unknown"],
	"indexes-unavailable": orphanPurgeItemReasonText["indexes-unavailable"],
	"claim-unknown":       orphanPurgeItemReasonText["claim-unknown"],
	"claim-budget":        orphanPurgeItemReasonText["claim-budget"],
	"owned":               "A worker or reader protects this media.",
	"publication-pending": orphanPurgeItemReasonText["publication-pending"],
	"claim-age":           orphanPurgeItemReasonText["claim-age"],
	"restore-required":    orphanPurgeItemReasonText["restore-required"],
	"orphan-pending":      "Private orphan storage already holds, or may hold, a copy of this media.",
	"managed-lifecycle":   orphanPurgeItemReasonText["managed-lifecycle"],
	"occupied":            "A different file already uses this name; it is never overwritten.",
}

type orphanStageEvidence struct {
	Hash     string               `json:"hash"`
	Clock    orphanPurgeClock     `json:"clock"`
	Identity fileeffects.Identity `json:"identity"`
	Bytes    int64                `json:"bytes"`
}

type orphanStagePolicy struct {
	Revision  int64  `json:"revision"`
	Lifecycle int64  `json:"lifecycle"`
	Storage   string `json:"storage"`
}

type orphanMoveSkipped struct {
	Hash   string `json:"hash"`
	State  string `json:"state"`
	Reason string `json:"reason"`
}

type orphanStageSnapshot struct {
	Kind    string                `json:"kind"`
	Items   []orphanStageEvidence `json:"items"`
	Skipped []orphanMoveSkipped   `json:"skipped"`
	Policy  orphanStagePolicy     `json:"policy"`
}

type orphanRecoverEvidence struct {
	Item        recordingcleanup.JournalItem `json:"item"`
	Bytes       int64                        `json:"bytes"`
	Destination string                       `json:"destination"`
	Published   *fileeffects.Identity        `json:"published"`
}

type orphanRecoverSnapshot struct {
	Kind    string                  `json:"kind"`
	From    string                  `json:"from"`
	Items   []orphanRecoverEvidence `json:"items"`
	Skipped []orphanMoveSkipped     `json:"skipped"`
	Storage string                  `json:"storage"`
}

type orphanMoveReviewItem struct {
	Hash        string `json:"hash"`
	Bytes       int64  `json:"bytes"`
	Destination any    `json:"destination"`
}

func orphanMoveSkip(hash, reason string) orphanMoveSkipped {
	state := "protected"
	switch reason {
	case "referenced":
		state = "referenced"
	case "missing", "foreign-entry", "changed", "oversized", "content-mismatch", "clock-unknown", "reference-unknown", "indexes-unavailable", "claim-unknown", "claim-budget":
		state = "unresolved"
	}
	return orphanMoveSkipped{hash, state, reason}
}

func orphanMoveRefused(reasons []string) error {
	messages := []string{}
	for _, reason := range reasons {
		if text := orphanMoveReasonText[reason]; !slices.Contains(messages, text) {
			messages = append(messages, text)
		}
	}
	return api.Fail(409, strings.Join(messages, " ")+" Nothing was changed.")
}

func orphanMoveNothing(message string, skipped []orphanMoveSkipped) error {
	reasons := []string{}
	for _, skip := range skipped {
		if text := orphanMoveAssetText[skip.Reason]; !slices.Contains(reasons, text) {
			reasons = append(reasons, text)
		}
	}
	return api.Fail(409, message+" "+strings.Join(reasons, " ")+" Nothing was changed.")
}

func (c *recordingCleanup) orphanMovePolicy(q recordingQueries, action string) (orphanStagePolicy, error) {
	out := orphanStagePolicy{}
	reasons := []string{}
	if action == "stage" {
		row, err := orphanPolicyRow(q)
		if err != nil {
			return out, err
		}
		if row == nil {
			return out, orphanMoveRefused([]string{"policy-off"})
		}
		out.Revision = policyRevision(row)
		switch policyState(row) {
		case "off":
			reasons = append(reasons, "policy-off")
		case "paused":
			reasons = append(reasons, "policy-paused")
		case "active":
			loss, err := c.observeOrphanPolicy(q, row)
			if err != nil {
				return out, err
			}
			if loss.Reason != "" {
				reasons = append(reasons, "policy-paused")
			}
		}
		life, err := lifecyclePolicyRow(q)
		if err != nil {
			return out, err
		}
		state := policyState(life)
		if state != "active" && state != "draining" {
			reasons = append(reasons, "lifecycle-off")
		} else if state != "active" || c.cutoverState() != "complete" {
			reasons = append(reasons, "server-draining")
		}
		out.Lifecycle = policyRevision(life)
	}
	reconcile, err := c.orphanReconcileStatus(q)
	if err != nil {
		return out, err
	}
	archive, err := c.orphanArchiveReasons(q, reconcile)
	if err != nil {
		return out, err
	}
	reasons = append(reasons, archive...)
	if len(reasons) > 0 {
		return out, orphanMoveRefused(reasons)
	}
	out.Storage, err = c.archiveFingerprint(q)
	return out, err
}

func parseOrphanMove(r *api.Request, required int, optionalHashes bool) (*jsjson.Object, []string, string, error) {
	raw, err := r.ReadStrictJSON(recordingCleanupFields)
	if err != nil {
		return nil, nil, "", err
	}
	if err := r.Read(recordingAdmin); err != nil {
		return nil, nil, "", err
	}
	input, ok := raw.(*jsjson.Object)
	if !ok {
		return nil, nil, "", api.Fail(400, "Check the orphan media fields.")
	}
	value, hasHashes := input.Get("hashes")
	var hashes []string
	if hasHashes || !optionalHashes {
		if chosen, ok := value.([]any); ok && len(chosen) > 8 {
			return nil, nil, "", api.Fail(400, "Choose 1 to 8 distinct orphan media ids.")
		}
		var valid bool
		hashes, valid = selectOrphanPurgeHashes(value)
		if !valid {
			return nil, nil, "", api.Fail(400, "Check the orphan media fields.")
		}
		if optionalHashes {
			required++
		}
	}
	note, err := purgeReviewNote(input, required)
	if err != nil {
		return nil, nil, "", api.Fail(400, "Check the orphan media fields.")
	}
	return input, hashes, note, nil
}

func stagePublishedClock(archive *recordingcleanup.Archive, hash string) (recordingcleanup.OrphanAssetClock, string, error) {
	clock, err := archive.PublishedClock(hash)
	switch {
	case errors.Is(err, os.ErrNotExist):
		return clock, "missing", nil
	case errors.Is(err, fileeffects.ErrUnsafe):
		return clock, "foreign-entry", nil
	case err != nil:
		return clock, "", orphanArchiveError(err)
	case clock.Bytes() < 1:
		return clock, "foreign-entry", nil
	case clock.Bytes() > 24*1048576:
		return clock, "oversized", nil
	default:
		return clock, "", nil
	}
}

func stageEvidenceFence(s *api.Scope, archive *recordingcleanup.Archive, items []orphanStageEvidence,
	owner *recordingcleanup.OrphanMetadataOwner, except any, moved map[string]bool) error {
	for _, item := range items {
		clock, failure, err := stagePublishedClock(archive, item.Hash)
		if err != nil {
			return err
		}
		if failure == "missing" && moved[item.Hash] {
			changed, _ := strconv.ParseInt(item.Clock.Ctime, 10, 64)
			born, _ := strconv.ParseInt(item.Clock.Birth, 10, 64)
			clock = recordingcleanup.OrphanAssetClock{Identity: item.Identity, Changed: changed, Born: born}
			failure = ""
		}
		if failure != "" || makeOrphanPurgeClock(clock) != item.Clock || clock.Identity != item.Identity {
			return api.Fail(409, orphanMoveChanged)
		}
		decision, err := recordingcleanup.OrphanStageFence(s, item.Hash, clock, s.Now(), owner, except)
		if err != nil {
			return orphanArchiveError(err)
		}
		if decision.Reason != "" {
			return api.Fail(409, orphanMoveAssetText[decision.Reason]+" Review again. Nothing was changed.")
		}
	}
	return nil
}

func (c *recordingCleanup) previewOrphanStage(r *api.Request) (api.Response, error) {
	_, hashes, note, err := parseOrphanMove(r, 1, false)
	if err != nil {
		return api.Response{}, err
	}
	if err := c.settleOrphanPolicy(r); err != nil {
		return api.Response{}, err
	}
	if err := r.Read(func(s *api.Scope) error { _, err := c.orphanMovePolicy(s, "stage"); return err }); err != nil {
		return api.Response{}, err
	}
	archive, _, err := c.lockOrphanArchive(r)
	if err != nil {
		return api.Response{}, err
	}
	defer archive.Close()
	snapshot := orphanStageSnapshot{Kind: "stage", Items: []orphanStageEvidence{}, Skipped: []orphanMoveSkipped{}}
	for _, hash := range hashes {
		before, failure, err := stagePublishedClock(archive, hash)
		if err != nil {
			return api.Response{}, err
		}
		if failure == "" {
			err = r.Read(func(s *api.Scope) error {
				if err := recordingAdmin(s); err != nil {
					return err
				}
				decision, err := recordingcleanup.OrphanStageFence(s, hash, before, s.Now(), nil, nil)
				failure = decision.Reason
				return orphanArchiveError(err)
			})
			if err != nil {
				return api.Response{}, err
			}
		}
		if failure == "" {
			evidence, err := archive.InspectAsset(hash, &before.Identity)
			if err != nil {
				return api.Response{}, orphanArchiveError(err)
			}
			after, afterFailure, err := stagePublishedClock(archive, hash)
			if err != nil {
				return api.Response{}, err
			}
			switch {
			case evidence.State != "ok":
				failure = "content-mismatch"
			case afterFailure != "" || after != before:
				failure = "changed"
			default:
				snapshot.Items = append(snapshot.Items, orphanStageEvidence{hash, makeOrphanPurgeClock(before), before.Identity, evidence.Bytes})
			}
		}
		if failure != "" {
			snapshot.Skipped = append(snapshot.Skipped, orphanMoveSkip(hash, failure))
		}
	}
	if len(snapshot.Items) == 0 {
		return api.Response{}, orphanMoveNothing("None of these media files can be staged.", snapshot.Skipped)
	}
	view := orphanReconcilePreview{Action: "stage", Items: []any{}, Skipped: []any{}, Findings: []string{}, Note: note, Explanation: orphanStageExplanation}
	for _, item := range snapshot.Items {
		view.Items = append(view.Items, orphanMoveReviewItem{item.Hash, item.Bytes, nil})
	}
	for _, item := range snapshot.Skipped {
		view.Skipped = append(view.Skipped, item)
	}
	err = r.Write(func(w *api.Writing) error {
		if err := recordingAdmin(&w.Scope); err != nil {
			return err
		}
		var err error
		snapshot.Policy, err = c.orphanMovePolicy(w, "stage")
		if err != nil {
			return err
		}
		if err := stageEvidenceFence(&w.Scope, archive, snapshot.Items, nil, nil, nil); err != nil {
			return err
		}
		return saveOrphanReview(w, &view, snapshot)
	})
	return purgeResponse(201, view, err)
}

func orphanRecoverySource(archive *recordingcleanup.Archive, stage string) (map[string]recordingcleanup.JournalItem, error) {
	journal, err := archive.ReadJournal(stage, recordingcleanup.OrphanFormat)
	if err != nil {
		return nil, purgeJournalError(err)
	}
	source, ok := journal.Begin.(*recordingcleanup.OrphanBegin)
	if !ok || source.Action != "stage" {
		return nil, api.Fail(503, "The orphan media plan changed or is unavailable. Nothing was changed.")
	}
	items := map[string]recordingcleanup.JournalItem{}
	for _, item := range source.Items {
		if journal.Intents[item.Hash] {
			items[item.Hash] = item
		}
	}
	return items, nil
}

func orphanRecoveryReferences(q recordingQueries, item recordingcleanup.JournalItem, at int64) string {
	time, _ := strconv.ParseInt(item.Identity.Mtime, 10, 64)
	clock := recordingcleanup.OrphanAssetClock{Identity: item.Identity, Changed: time, Born: time}
	decision := recordingcleanup.OrphanMetadata(q, item.Hash, clock, at, nil)
	if slices.Contains([]string{"purged-reference", "reference-unknown", "indexes-unavailable"}, decision.Reason) {
		return decision.Reason
	}
	return ""
}

func recoverEvidenceFence(s *api.Scope, archive *recordingcleanup.Archive, snapshot orphanRecoverSnapshot) error {
	progress, err := firstRow(s, "SELECT state,verified FROM recording_orphan_progress WHERE operation_id=?", snapshot.From)
	if err != nil {
		return err
	}
	settled, err := orphanSourceSettled(s, progress, snapshot.From)
	if err != nil {
		return err
	}
	if !settled {
		return api.Fail(409, "The staging of this media needs reconciliation first. Nothing was changed.")
	}
	for _, evidence := range snapshot.Items {
		item := evidence.Item
		if _, err := archive.SlotClock(item); err != nil {
			return api.Fail(409, "A private media file changed. Review again. Nothing was changed.")
		}
		published, err := archive.PublishedIdentity(item.Hash)
		if err != nil && !errors.Is(err, os.ErrNotExist) ||
			(published == nil) != (evidence.Published == nil) ||
			published != nil && *published != *evidence.Published {
			return api.Fail(409, "The published name of a reviewed media file changed. Review again.")
		}
		blocked, err := orphanRecoveryBlocked(s, snapshot.From, item.Hash)
		if err != nil {
			return err
		}
		if blocked {
			return api.Fail(409, "Another recovery of this media is unsettled. Nothing was changed.")
		}
		held, err := orphanPurgeHolds(s, snapshot.From, item.Hash, nil)
		if err != nil {
			return err
		}
		if held {
			return api.Fail(409, "A permanent removal of this media is running, unsettled or done. Nothing was changed.")
		}
		if reason := orphanRecoveryReferences(s, item, s.Now()); reason != "" {
			return api.Fail(409, orphanMoveAssetText[reason]+" Nothing was changed.")
		}
	}
	return nil
}

func (c *recordingCleanup) previewOrphanRecover(r *api.Request) (api.Response, error) {
	input, hashes, note, err := parseOrphanMove(r, 1, true)
	if err != nil {
		return api.Response{}, err
	}
	from, ok := cleanupIdentity(cleanupField(input, "operationId"))
	if !ok {
		return api.Response{}, api.Fail(400, "Check the orphan media fields.")
	}
	if err := c.settleOrphanPolicy(r); err != nil {
		return api.Response{}, err
	}
	var views []orphanOperationItem
	var saved []media.Row
	if err := r.Read(func(s *api.Scope) error {
		row, err := orphanPurgeStage(s, from)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(404, "This operation is unavailable.")
		}
		if _, err := c.orphanMovePolicy(s, "recover"); err != nil {
			return err
		}
		operation, err := c.orphanOperationView(s, row, true)
		if err != nil {
			return err
		}
		views = operation.Items
		saved, err = scanRows(s, "SELECT * FROM recording_orphan_operation_items WHERE operation_id=? ORDER BY ordinal", from)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	recoverable := map[string]bool{}
	for _, item := range views {
		if item.Recoverable {
			recoverable[item.Hash] = true
			if _, selected := input.Get("hashes"); !selected {
				hashes = append(hashes, item.Hash)
			}
		}
	}
	if len(hashes) == 0 {
		return api.Response{}, api.Fail(409, "Nothing from this operation can be returned now.")
	}
	for _, hash := range hashes {
		if !recoverable[hash] {
			return api.Response{}, api.Fail(409, "This media cannot be returned now. Reload the operation. Nothing was changed.")
		}
	}
	archive, _, err := c.lockOrphanArchive(r)
	if err != nil {
		return api.Response{}, err
	}
	defer archive.Close()
	source, err := orphanRecoverySource(archive, from)
	if err != nil {
		return api.Response{}, err
	}
	rows := map[string]media.Row{}
	for _, row := range saved {
		rows[scanText(row, "hash")] = row
	}
	snapshot := orphanRecoverSnapshot{Kind: "recover", From: from, Items: []orphanRecoverEvidence{}, Skipped: []orphanMoveSkipped{}}
	for _, hash := range hashes {
		row := rows[hash]
		item, ok := purgePrivateItem(row, "item")
		if !ok {
			return api.Response{}, api.Fail(503, "This operation is unavailable.")
		}
		var reason string
		if err := r.Read(func(s *api.Scope) error {
			if err := recordingAdmin(s); err != nil {
				return err
			}
			reason = orphanRecoveryReferences(s, item, s.Now())
			return nil
		}); err != nil {
			return api.Response{}, err
		}
		if reason == "" && (source[hash] != item || !returnSlotMatches(archive, item)) {
			reason = "changed"
		}
		evidence := orphanRecoverEvidence{Item: item, Bytes: int64(api.Number(row["bytes"].JS())), Destination: "free"}
		if reason == "" {
			published, err := archive.PublishedIdentity(hash)
			switch {
			case errors.Is(err, os.ErrNotExist):
			case err != nil || !returnPublishedMatches(archive, hash, published):
				reason = "occupied"
			default:
				evidence.Destination, evidence.Published = "matching", published
			}
		}
		if reason != "" {
			snapshot.Skipped = append(snapshot.Skipped, orphanMoveSkip(hash, reason))
		} else {
			snapshot.Items = append(snapshot.Items, evidence)
		}
	}
	if len(snapshot.Items) == 0 {
		return api.Response{}, orphanMoveNothing("None of this media can be returned now.", snapshot.Skipped)
	}
	view := orphanReconcilePreview{Action: "recover", OperationID: &from, Items: []any{}, Skipped: []any{}, Findings: []string{}, Note: note, Explanation: orphanRecoverExplanation}
	for _, item := range snapshot.Items {
		view.Items = append(view.Items, orphanMoveReviewItem{item.Item.Hash, item.Bytes, item.Destination})
	}
	for _, item := range snapshot.Skipped {
		view.Skipped = append(view.Skipped, item)
	}
	err = r.Write(func(w *api.Writing) error {
		if err := recordingAdmin(&w.Scope); err != nil {
			return err
		}
		policy, err := c.orphanMovePolicy(w, "recover")
		if err != nil {
			return err
		}
		snapshot.Storage = policy.Storage
		if err := recoverEvidenceFence(&w.Scope, archive, snapshot); err != nil {
			return err
		}
		return saveOrphanReview(w, &view, snapshot)
	})
	return purgeResponse(201, view, err)
}

func saveOrphanReview(w *api.Writing, view *orphanReconcilePreview, snapshot any) error {
	if err := orphanReviewLimit(w); err != nil {
		return err
	}
	body, err := jsjson.Marshal(snapshot)
	if err != nil {
		return err
	}
	key, at := newID(), w.Now()
	proof := jsjson.NewObject()
	proof.Set("key", key)
	proof.Set("action", view.Action)
	proof.Set("actor", w.Profile.ID)
	proof.Set("account", w.Profile.AccountID)
	proof.Set("from", view.OperationID)
	proof.Set("snapshot", string(body))
	proof.Set("note", view.Note)
	proof.Set("at", at)
	view.ID, view.ExpiresAt = key, at+recordingCleanupReviewMs
	view.Digest, err = cleanupDigest(proof)
	if err != nil {
		return err
	}
	_, err = w.Exec("INSERT INTO recording_orphan_reviews VALUES (?,?,?,?,?,?,?,?,?,?,NULL,NULL)", key, view.Action, w.Profile.ID, w.Profile.AccountID,
		view.OperationID, string(body), view.Digest, view.Note, at, view.ExpiresAt)
	return err
}
