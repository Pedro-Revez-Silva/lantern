package routes

import (
	"errors"
	"math"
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

const orphanPurgeExplanation = "These exact private files were staged out of the archive by a reviewed orphan staging, are still unused by every recording (including hidden and removed ones) and are owned by no worker. Removal deletes each one permanently with the native helper. This cannot be undone: removed files cannot be recovered by Lantern, a recovery or a backup restore. A published file with the same contents is never touched."
const orphanPurgeSourceRefusal = "The private orphan media changed or its review is unavailable; nothing was removed."
const orphanPurgeChanged = "A reviewed private file changed. Review again. Nothing was removed."

var orphanPurgeItemReasonText = map[string]string{
	"not-staged":          "This staging did not confirm moving this file into private storage.",
	"not-private":         "The exact staged file is no longer in its private place.",
	"window":              "The recovery window has not passed for this file yet.",
	"clock-unknown":       "The file’s timestamps are unavailable or in the future.",
	"changed":             "The private file changed while it was checked.",
	"content-mismatch":    "The private file’s contents do not match its id.",
	"oversized":           "The file is larger than the supported 24 MB.",
	"referenced":          "A recording uses this media.",
	"purged-reference":    "A permanently removed recording still refers to this media.",
	"reference-unknown":   "Recording references could not be checked completely.",
	"indexes-unavailable": "Recording reference indexes are unavailable.",
	"claim-unknown":       "Worker protection records could not be checked completely.",
	"claim-budget":        "There are more protection records than one check supports.",
	"owned":               "A worker, reader or publisher protects this media.",
	"publication-pending": "A recording or trim may still publish media.",
	"claim-age":           "A worker started before this file last changed.",
	"restore-required":    "The archive needs reconciliation after a restore.",
	"managed-lifecycle":   "Recording removal evidence includes this media.",
	"orphan-pending":      "Another orphan staging or recovery of this media is unsettled.",
	"purge-pending":       "An earlier removal of this file is running, unconfirmed or already done.",
}

type orphanPurgeClock struct {
	Device string `json:"device"`
	Inode  string `json:"inode"`
	Size   string `json:"size"`
	Mtime  string `json:"mtime"`
	Ctime  string `json:"ctime"`
	Birth  string `json:"birth"`
}

func makeOrphanPurgeClock(c recordingcleanup.OrphanAssetClock) orphanPurgeClock {
	return orphanPurgeClock{c.Device, c.Inode, c.Size, c.Mtime, strconv.FormatInt(c.Changed, 10), strconv.FormatInt(c.Born, 10)}
}

type orphanPurgePlanEvidence struct {
	Item          recordingcleanup.JournalItem `json:"item"`
	Clock         orphanPurgeClock             `json:"clock"`
	Bytes         int64                        `json:"bytes"`
	StagedAt      float64                      `json:"stagedAt"`
	PublishedCopy bool                         `json:"publishedCopy"`
}

type orphanPurgeSkipped struct {
	Hash   string `json:"hash"`
	Reason string `json:"reason"`
}

type orphanPurgeSnapshot struct {
	Kind    string                    `json:"kind"`
	Stage   string                    `json:"stage"`
	Items   []orphanPurgePlanEvidence `json:"items"`
	Skipped []orphanPurgeSkipped      `json:"skipped"`
	Policy  orphanPurgePolicyFacts    `json:"policy"`
}

type orphanPurgeReviewItem struct {
	Hash          string  `json:"hash"`
	Bytes         int64   `json:"bytes"`
	StagedAt      float64 `json:"stagedAt"`
	PublishedCopy bool    `json:"publishedCopy"`
}

type orphanPurgeReviewView struct {
	ID          string                  `json:"id"`
	Action      string                  `json:"action"`
	Operation   *string                 `json:"operationId"`
	Digest      string                  `json:"digest"`
	ExpiresAt   int64                   `json:"expiresAt"`
	Items       []orphanPurgeReviewItem `json:"items"`
	Skipped     []orphanPurgeSkipped    `json:"skipped"`
	TotalBytes  int64                   `json:"totalBytes"`
	WindowDays  float64                 `json:"windowDays"`
	Findings    []string                `json:"findings"`
	More        bool                    `json:"more"`
	Note        string                  `json:"note"`
	Explanation string                  `json:"explanation"`
}

func orphanPurgeLayout(r *api.Request, c *recordingCleanup) (*recordingcleanup.Archive, error) {
	archive, _, err := c.lockOrphanArchive(r)
	return archive, err
}

func orphanPurgeSource(archive *recordingcleanup.Archive, stage string) (map[string]recordingcleanup.JournalItem, error) {
	state, err := archive.ReadJournal(stage, recordingcleanup.OrphanFormat)
	if errors.Is(err, os.ErrNotExist) {
		return nil, api.Fail(503, orphanPurgeSourceRefusal)
	}
	if err != nil {
		return nil, purgeJournalError(err)
	}
	plan, ok := state.Begin.(*recordingcleanup.OrphanBegin)
	if !ok || plan.Action != "stage" {
		return nil, api.Fail(503, orphanPurgeSourceRefusal)
	}
	out := map[string]recordingcleanup.JournalItem{}
	for _, item := range plan.Items {
		if state.Intents[item.Hash] && state.Receipts[item.Hash] == "staged" {
			out[item.Hash] = item
		}
	}
	return out, nil
}

func orphanPurgeWindowReason(clock recordingcleanup.OrphanAssetClock, staged, days float64, at int64) string {
	mtime, err := strconv.ParseInt(clock.Mtime, 10, 64)
	if err != nil || clock.Born <= 0 || clock.Changed <= 0 || mtime <= 0 || clock.Latest()/1000000 > at || staged > float64(at) || math.IsNaN(staged) || math.IsInf(staged, 0) {
		return "clock-unknown"
	}
	limit := float64(at) - days*purgeDay
	if math.IsNaN(limit) || math.IsInf(limit, 0) || math.Trunc(limit) != limit {
		return "clock-unknown"
	}
	if float64(clock.Changed/1000000) >= limit || staged >= limit {
		return "window"
	}
	return ""
}

func orphanPurgeItemFence(s *api.Scope, stage, hash string, clock recordingcleanup.OrphanAssetClock, staged, days float64,
	owner *recordingcleanup.OrphanMetadataOwner, except any) (string, error) {
	row, err := orphanPurgeStage(s, stage)
	if err != nil {
		return "", err
	}
	private, err := orphanStagePrivate(s, stage, hash)
	if err != nil {
		return "", err
	}
	if row == nil || !private || row["created_at"].JS() != staged {
		return "not-staged", nil
	}
	if reason := orphanPurgeWindowReason(clock, staged, days, s.Now()); reason != "" {
		return reason, nil
	}
	pending, err := cleanupExists(s, `SELECT 1 FROM recording_orphan_operation_items i
		JOIN recording_orphan_progress p ON p.operation_id=i.operation_id
		JOIN recording_orphan_outcomes o ON o.operation_id=i.operation_id AND o.hash=i.hash
		WHERE i.hash=? AND (p.state IN ('running','interrupted') OR p.verified=0 OR o.outcome IN ('pending','unknown')) LIMIT 1`, hash)
	if err != nil {
		return "", err
	}
	if !pending {
		pending, err = cleanupExists(s, `SELECT 1 FROM recording_orphan_operations r JOIN recording_orphan_outcomes o ON o.operation_id=r.id
			JOIN recording_orphan_progress p ON p.operation_id=r.id
			WHERE r.from_operation_id=? AND o.hash=? AND (p.state IN ('running','interrupted') OR p.verified=0 OR o.outcome IN ('pending','unknown')) LIMIT 1`, stage, hash)
		if err != nil {
			return "", err
		}
	}
	if !pending {
		pending, err = orphanStageHasClaim(s, stage)
		if err != nil {
			return "", err
		}
	}
	if pending {
		return "orphan-pending", nil
	}
	held, err := orphanPurgeHolds(s, stage, hash, except)
	if err != nil {
		return "", err
	}
	if held {
		return "purge-pending", nil
	}
	present, err := cleanupHas(s, "recording_purge_assets")
	if err != nil {
		return "", err
	}
	if present {
		const index = "recording_orphan_purge_asset_hash"
		columns, err := s.IndexColumns(index)
		if err != nil || !slices.Equal(columns, []string{"hash", "operation_id"}) {
			return "indexes-unavailable", nil
		}
		managed, err := cleanupExists(s, "SELECT 1 FROM recording_purge_assets INDEXED BY "+index+" WHERE hash=? LIMIT 1", hash)
		if err != nil {
			return "", err
		}
		if managed {
			return "managed-lifecycle", nil
		}
	}
	decision := recordingcleanup.OrphanMetadata(s, hash, clock, s.Now(), owner)
	if decision.State != "" {
		if _, known := orphanPurgeItemReasonText[decision.Reason]; !known {
			return "reference-unknown", nil
		}
		return decision.Reason, nil
	}
	return "", nil
}

func orphanPurgeFence(s *api.Scope, archive *recordingcleanup.Archive, review orphanPurgeSnapshot, owner *recordingcleanup.OrphanMetadataOwner, except any, done map[string]bool) error {
	if err := archive.Check(); err != nil {
		return orphanArchiveError(err)
	}
	for _, evidence := range review.Items {
		item := evidence.Item
		if done[item.Hash] {
			continue
		}
		clock, err := archive.SlotClock(item)
		if err != nil || makeOrphanPurgeClock(clock) != evidence.Clock {
			return api.Fail(409, orphanPurgeChanged)
		}
		failure, err := orphanPurgeItemFence(s, review.Stage, item.Hash, clock, evidence.StagedAt, review.Policy.WindowDays, owner, except)
		if err != nil {
			return err
		}
		if failure != "" {
			return api.Fail(409, orphanPurgeItemReasonText[failure]+" Review again. Nothing was removed.")
		}
	}
	return nil
}

func selectOrphanPurgeHashes(value any) ([]string, bool) {
	raw, ok := value.([]any)
	if !ok || len(raw) == 0 || len(raw) > 8 {
		return nil, false
	}
	out := make([]string, 0, len(raw))
	for _, entry := range raw {
		hash, ok := entry.(string)
		if !ok || !fileeffects.ValidHash(hash) || slices.Contains(out, hash) {
			return nil, false
		}
		out = append(out, hash)
	}
	return out, true
}

func (c *recordingCleanup) requireOrphanPurgePolicy(q recordingQueries) (orphanPurgePolicyFacts, error) {
	row, err := orphanPurgePolicyRow(q)
	if err != nil {
		return orphanPurgePolicyFacts{}, err
	}
	if row == nil {
		return orphanPurgePolicyFacts{}, api.Fail(409, orphanPurgeRefusal([]string{"policy-off"}))
	}
	reasons, err := c.orphanPurgeReasons(q, row)
	if err != nil {
		return orphanPurgePolicyFacts{}, err
	}
	if len(reasons) != 0 {
		return orphanPurgePolicyFacts{}, api.Fail(409, orphanPurgeRefusal(reasons))
	}
	return c.orphanPurgeFacts(q, row)
}

func (c *recordingCleanup) previewOrphanPurge(r *api.Request, input *jsjson.Object) (api.Response, error) {
	stage, stageOK := cleanupIdentity(cleanupField(input, "operationId"))
	hashes, hashOK := selectOrphanPurgeHashes(cleanupField(input, "hashes"))
	note, err := purgeReviewNote(input, 2)
	if !stageOK || !hashOK || err != nil {
		return api.Response{}, api.Fail(400, orphanPurgeFields)
	}
	if err := c.settleOrphanPurgePolicy(r); err != nil {
		return api.Response{}, err
	}
	var stagedAt float64
	if err := r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		if _, err := c.requireOrphanPurgePolicy(s); err != nil {
			return err
		}
		row, err := orphanPurgeStage(s, stage)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(404, "This staging is unavailable.")
		}
		stagedAt = api.Number(row["created_at"].JS())
		for _, hash := range hashes {
			ok, err := cleanupExists(s, "SELECT 1 FROM recording_orphan_operation_items WHERE operation_id=? AND hash=?", stage, hash)
			if err != nil {
				return err
			}
			if !ok {
				return api.Fail(400, "Choose media from this staging only.")
			}
		}
		return nil
	}); err != nil {
		return api.Response{}, err
	}
	archive, err := orphanPurgeLayout(r, c)
	if err != nil {
		return api.Response{}, err
	}
	defer archive.Close()
	source, err := orphanPurgeSource(archive, stage)
	if err != nil {
		return api.Response{}, err
	}
	snapshot := orphanPurgeSnapshot{Kind: "purge", Stage: stage, Items: []orphanPurgePlanEvidence{}, Skipped: []orphanPurgeSkipped{}}
	if err := r.Read(func(s *api.Scope) error {
		var err error
		snapshot.Policy, err = c.requireOrphanPurgePolicy(s)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	for _, hash := range hashes {
		item, ok := source[hash]
		evidence, failure, err := assessOrphanPurgeItem(archive, hash, item, ok, stagedAt)
		if err != nil {
			return api.Response{}, err
		}
		err = r.Read(func(s *api.Scope) error {
			if err := recordingAdmin(s); err != nil {
				return err
			}
			if failure != "" {
				held, err := orphanPurgeHolds(s, stage, hash, nil)
				if held {
					failure = "purge-pending"
				}
				return err
			}
			clock, err := archive.SlotClock(item)
			if err != nil || makeOrphanPurgeClock(clock) != evidence.Clock {
				failure = "changed"
				return nil
			}
			failure, err = orphanPurgeItemFence(s, stage, hash, clock, stagedAt, snapshot.Policy.WindowDays, nil, nil)
			return err
		})
		if err != nil {
			return api.Response{}, err
		}
		if failure != "" {
			snapshot.Skipped = append(snapshot.Skipped, orphanPurgeSkipped{hash, failure})
		} else {
			snapshot.Items = append(snapshot.Items, evidence)
		}
	}
	if len(snapshot.Items) == 0 {
		messages := []string{}
		for _, skip := range snapshot.Skipped {
			message := orphanPurgeItemReasonText[skip.Reason]
			if !slices.Contains(messages, message) {
				messages = append(messages, message)
			}
		}
		return api.Response{}, api.Fail(409, "None of these private files can be removed now. "+strings.Join(messages, " ")+" Nothing was removed.")
	}
	view := orphanPurgeReviewView{Action: "purge", Operation: &stage, Items: []orphanPurgeReviewItem{}, Skipped: snapshot.Skipped,
		Findings: []string{}, Note: note, Explanation: orphanPurgeExplanation}
	err = r.Write(func(w *api.Writing) error {
		if err := recordingAdmin(&w.Scope); err != nil {
			return err
		}
		var err error
		snapshot.Policy, err = c.requireOrphanPurgePolicy(w)
		if err != nil {
			return err
		}
		if err := orphanPurgeFence(&w.Scope, archive, snapshot, nil, nil, nil); err != nil {
			return err
		}
		return createOrphanPurgeReview(w, &view, snapshot)
	})
	if err != nil {
		return api.Response{}, err
	}
	view.WindowDays = snapshot.Policy.WindowDays
	for _, e := range snapshot.Items {
		view.Items = append(view.Items, orphanPurgeReviewItem{e.Item.Hash, e.Bytes, e.StagedAt, e.PublishedCopy})
		view.TotalBytes += e.Bytes
	}
	return purgeResponse(201, view, nil)
}

func assessOrphanPurgeItem(archive *recordingcleanup.Archive, hash string, item recordingcleanup.JournalItem, known bool, stagedAt float64) (orphanPurgePlanEvidence, string, error) {
	if !known {
		return orphanPurgePlanEvidence{}, "not-staged", nil
	}
	before, err := archive.SlotClock(item)
	if err != nil {
		return orphanPurgePlanEvidence{}, "not-private", nil
	}
	inspected, err := archive.InspectSlot(item)
	if err != nil {
		return orphanPurgePlanEvidence{}, "", orphanArchiveError(err)
	}
	if inspected.State != "ok" {
		reason := inspected.Reason
		if reason == "" {
			reason = "not-private"
		}
		return orphanPurgePlanEvidence{}, reason, nil
	}
	after, err := archive.SlotClock(item)
	if err != nil || before != after || inspected.Changed.Nano() != after.Changed {
		return orphanPurgePlanEvidence{}, "changed", nil
	}
	_, publishedErr := archive.PublishedBytes(hash)
	if publishedErr != nil && !errors.Is(publishedErr, os.ErrNotExist) {
		return orphanPurgePlanEvidence{}, "", orphanArchiveError(publishedErr)
	}
	return orphanPurgePlanEvidence{item, makeOrphanPurgeClock(after), inspected.Bytes, stagedAt, publishedErr == nil}, "", nil
}

func createOrphanPurgeReview(w *api.Writing, view *orphanPurgeReviewView, snapshot any) error {
	if err := recordingAdmin(&w.Scope); err != nil {
		return err
	}
	if err := orphanPurgePendingReviews(w); err != nil {
		return err
	}
	serialized, err := jsjson.Marshal(snapshot)
	if err != nil {
		return err
	}
	key, at := newID(), w.Now()
	proof := jsjson.NewObject()
	proof.Set("key", key)
	proof.Set("action", view.Action)
	proof.Set("actor", w.Profile.ID)
	proof.Set("account", w.Profile.AccountID)
	proof.Set("stage", view.Operation)
	proof.Set("snapshot", string(serialized))
	proof.Set("note", view.Note)
	proof.Set("at", at)
	view.ID, view.ExpiresAt = key, at+recordingCleanupReviewMs
	view.Digest, err = cleanupDigest(proof)
	if err != nil {
		return err
	}
	_, err = w.Exec("INSERT INTO recording_orphan_purge_reviews VALUES (?,?,?,?,?,?,?,?,?,?,NULL,NULL)", key, view.Action,
		w.Profile.ID, w.Profile.AccountID, view.Operation, string(serialized), view.Digest, view.Note, at, view.ExpiresAt)
	return err
}

func loadOrphanPurgeReview(s *api.Scope, action, id, digest string) (media.Row, error) {
	if err := recordingAdmin(s); err != nil {
		return nil, err
	}
	if _, err := orphanPurgePolicyRow(s); err != nil {
		return nil, err
	}
	row, err := orphanOptionalRow(s, "recording_orphan_purge_reviews", `SELECT * FROM recording_orphan_purge_reviews
		WHERE id=? AND action=? AND profile_id=? AND account_id=?`, id, action, s.Profile.ID, s.Profile.AccountID)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, api.Fail(404, "This review is unavailable.")
	}
	if row["digest"].JS() != digest {
		return nil, api.Fail(409, "This review changed. Review the current state again.")
	}
	return row, nil
}
