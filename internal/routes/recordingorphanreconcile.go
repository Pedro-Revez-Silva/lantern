package routes

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/recordingcleanup"
)

const orphanReconcilePath = "manage/recording-orphans/reconcile-previews"
const orphanReconcileExplanation = "Reconciliation records what the archive shows after a restart, crash or restore. It moves, deletes and retries nothing. Unconfirmed results stay unconfirmed, and protection records of stopped work are released only when no helper can still be running."

type orphanAdoption struct {
	Operation string                               `json:"operation"`
	Action    string                               `json:"action"`
	From      *string                              `json:"from"`
	FirstAt   int64                                `json:"firstAt"`
	Items     []recordingcleanup.OrphanObservation `json:"items"`
}

type orphanSettlement struct {
	Operation string                               `json:"operation"`
	Items     []recordingcleanup.OrphanObservation `json:"items"`
}

type orphanOwnerReview struct {
	Expired []string `json:"expired"`
	Waiting int      `json:"waiting"`
}

type orphanReconciliationSnapshot struct {
	Kind     string             `json:"kind"`
	Restored bool               `json:"restored"`
	Adopt    []orphanAdoption   `json:"adopt"`
	Settle   []orphanSettlement `json:"settle"`
	Verify   []orphanSettlement `json:"verify"`
	Owners   *orphanOwnerReview `json:"owners"`
	More     bool               `json:"more"`
}

func orphanArchiveError(err error) error {
	switch {
	case errors.Is(err, recordingcleanup.ErrArchiveBusy):
		return api.Fail(409, "The recording archive is being backed up or maintained, or an earlier media helper is still running. Try again after it finishes. Nothing was changed.")
	case errors.Is(err, recordingcleanup.ErrArchiveOwnership), errors.Is(err, recordingcleanup.ErrLayout), errors.Is(err, recordingcleanup.ErrOrphanSchema):
		return api.Fail(503, err.Error())
	default:
		return err
	}
}

func (c *recordingCleanup) lockOrphanArchive(r *api.Request) (*recordingcleanup.Archive, string, error) {
	var identity string
	if err := r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		if c.root == "" {
			return api.Fail(409, "No recording archive is configured. Nothing was changed.")
		}
		var err error
		identity, err = orphanArchiveID(s, c.root)
		return err
	}); err != nil {
		return nil, "", err
	}
	archive, err := recordingcleanup.LockArchive(c.root, identity, true)
	if err != nil {
		return nil, "", orphanArchiveError(err)
	}
	if _, err := archive.OpenLayout(false); err != nil {
		archive.Close()
		return nil, "", orphanArchiveError(err)
	}
	return archive, identity, nil
}

func orphanOperationItems(q recordingQueries, op string) ([]recordingcleanup.JournalItem, error) {
	rows, err := scanRows(q, "SELECT hash,owner,item,identity FROM recording_orphan_operation_items WHERE operation_id=? ORDER BY ordinal LIMIT 9", op)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 || len(rows) > 8 {
		return nil, api.Fail(503, "This operation is unavailable.")
	}
	items := make([]recordingcleanup.JournalItem, 0, len(rows))
	for _, row := range rows {
		item := recordingcleanup.JournalItem{Hash: scanText(row, "hash"), Owner: scanText(row, "owner"), Item: scanText(row, "item")}
		if encoded := scanText(row, "identity"); len(encoded) > 512 || json.Unmarshal([]byte(encoded), &item.Identity) != nil || !item.Valid() {
			return nil, api.Fail(503, "This operation is unavailable.")
		}
		items = append(items, item)
	}
	return items, nil
}

func orphanReconcilingOwners(q recordingQueries, at int64, purge bool) (orphanOwnerReview, bool, error) {
	owners := orphanOwnerReview{Expired: []string{}}
	condition := " IS NOT 'purge'"
	if purge {
		condition = "='purge'"
	}
	rows, err := scanRows(q, `SELECT k.operation,c.lease_until FROM recording_orphan_claims k
		JOIN media_claims c ON c.id=k.claim_id AND c.owner=k.owner
		WHERE (CASE WHEN json_valid(k.plan) THEN json_extract(k.plan,'$.action') END)`+condition+
		" ORDER BY k.at,k.claim_id LIMIT 33")
	if err != nil {
		return owners, false, err
	}
	dedup := map[string]bool{}
	for _, row := range rows {
		operation := scanText(row, "operation")
		if api.Number(row["lease_until"].JS()) > float64(at) {
			owners.Waiting++
		} else if !dedup[operation] && len(owners.Expired) < 32 {
			dedup[operation] = true
			owners.Expired = append(owners.Expired, operation)
		}
	}
	return owners, len(rows) > 32, nil
}

func orphanReconciliationFacts(s *api.Scope, archive *recordingcleanup.Archive) (orphanReconciliationSnapshot, error) {
	out := orphanReconciliationSnapshot{Kind: "reconcile", Adopt: []orphanAdoption{}, Settle: []orphanSettlement{}, Verify: []orphanSettlement{}}
	var err error
	out.Restored, err = cleanupExists(s, "SELECT 1 FROM settings WHERE key='recording_orphan_restored'")
	if err != nil {
		return out, err
	}
	journals, more, err := archive.UnknownOrphanJournals(func(id string) (bool, error) {
		return cleanupExists(s, "SELECT 1 FROM recording_orphan_operations WHERE id=?", id)
	})
	if err != nil {
		return out, orphanArchiveError(err)
	}
	for _, journal := range journals {
		begin := journal.Begin.(*recordingcleanup.OrphanBegin)
		items, err := archive.RecoverOrphanMoves(journal.Operation, begin.Action, begin.From, nil)
		if err != nil {
			return out, orphanArchiveError(err)
		}
		out.Adopt = append(out.Adopt, orphanAdoption{journal.Operation, begin.Action, begin.From, journal.FirstAt, items})
	}
	interrupted, err := scanRows(s, `SELECT o.id,o.action,o.from_operation_id FROM recording_orphan_progress p
		JOIN recording_orphan_operations o ON o.id=p.operation_id WHERE p.state IN ('running','interrupted')
		ORDER BY p.updated_at,p.operation_id LIMIT 33`)
	if err != nil {
		return out, err
	}
	for _, row := range interrupted[:min(32, len(interrupted))] {
		operation := scanText(row, "id")
		items, err := orphanOperationItems(s, operation)
		if err != nil {
			return out, err
		}
		var from *string
		if source := scanText(row, "from_operation_id"); source != "" {
			from = &source
		}
		observed, err := archive.RecoverOrphanMoves(operation, scanText(row, "action"), from, items)
		if err != nil {
			return out, orphanArchiveError(err)
		}
		out.Settle = append(out.Settle, orphanSettlement{operation, observed})
	}
	unverified, err := scanRows(s, `SELECT operation_id FROM recording_orphan_progress WHERE verified=0
		AND state NOT IN ('running','interrupted') ORDER BY updated_at,operation_id LIMIT 33`)
	if err != nil {
		return out, err
	}
	for _, row := range unverified[:min(32, len(unverified))] {
		operation := scanText(row, "operation_id")
		items, err := orphanOperationItems(s, operation)
		if err != nil {
			return out, err
		}
		seen := orphanSettlement{Operation: operation, Items: []recordingcleanup.OrphanObservation{}}
		for _, item := range items {
			location := archive.OrphanLocation(item)
			removed, _, err := orphanRemovalFacts(s, operation, item.Hash)
			if err != nil {
				return out, err
			}
			if removed {
				location = "missing"
			}
			outcome, err := firstRow(s, "SELECT outcome FROM recording_orphan_outcomes WHERE operation_id=? AND hash=?", operation, item.Hash)
			if err != nil {
				return out, err
			}
			state := scanText(outcome, "outcome")
			if state == "" {
				state = "unknown"
			}
			seen.Items = append(seen.Items, recordingcleanup.OrphanObservation{JournalItem: item, Outcome: state, Location: location})
		}
		out.Verify = append(out.Verify, seen)
	}
	owners, moreOwners, err := orphanReconcilingOwners(s, s.Now(), false)
	out.Owners = &owners
	out.More = more || len(interrupted) > 32 || len(unverified) > 32 || moreOwners
	return out, err
}

func orphanSnapshotDigest(snapshot orphanReconciliationSnapshot) (string, error) {
	snapshot.Owners = nil
	return cleanupDigest(snapshot)
}

func readOrphanReconciliation(r *api.Request, archive *recordingcleanup.Archive) (orphanReconciliationSnapshot, error) {
	var snapshot orphanReconciliationSnapshot
	err := r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		var err error
		snapshot, err = orphanReconciliationFacts(s, archive)
		return err
	})
	return snapshot, err
}

func orphanReconcileNote(r *api.Request) (string, error) {
	input, err := r.ReadStrictJSON(recordingCleanupFields)
	if err != nil {
		return "", err
	}
	if err := r.Read(recordingAdmin); err != nil {
		return "", err
	}
	obj, ok := input.(*jsjson.Object)
	if !ok {
		return "", api.Fail(400, orphanFields)
	}
	if hashes, ok := cleanupField(obj, "hashes").([]any); ok && len(hashes) > 8 {
		return "", api.Fail(400, "Choose 1 to 8 distinct orphan media ids.")
	}
	if obj.Len() == 0 {
		return "", nil
	}
	note, ok := cleanupNote(cleanupField(obj, "note"))
	if obj.Len() != 1 || !ok {
		return "", api.Fail(400, orphanFields)
	}
	return note, nil
}

func (c *recordingCleanup) previewOrphanReconcile(r *api.Request) (api.Response, error) {
	note, err := orphanReconcileNote(r)
	if err != nil {
		return api.Response{}, err
	}
	if err := c.settleOrphanPolicy(r); err != nil {
		return api.Response{}, err
	}
	archive, _, err := c.lockOrphanArchive(r)
	if err != nil {
		return api.Response{}, err
	}
	defer archive.Close()
	snapshot, err := readOrphanReconciliation(r, archive)
	if err != nil {
		return api.Response{}, err
	}
	if !snapshot.Restored && len(snapshot.Adopt)+len(snapshot.Settle)+len(snapshot.Verify)+len(snapshot.Owners.Expired) == 0 {
		message := "Nothing needs orphan reconciliation."
		if snapshot.Owners.Waiting > 0 {
			message = "Stopped orphan protection records have not expired yet. Try again in a minute."
		}
		return api.Response{}, api.Fail(409, message)
	}
	var view orphanReconcilePreview
	err = r.Write(func(w *api.Writing) error {
		if err := recordingAdmin(&w.Scope); err != nil {
			return err
		}
		if err := orphanReviewLimit(w); err != nil {
			return err
		}
		body, err := jsjson.Marshal(snapshot)
		if err != nil {
			return err
		}
		key, now := newID(), w.Now()
		digest, err := cleanupDigest(struct {
			Key      string  `json:"key"`
			Action   string  `json:"action"`
			Actor    string  `json:"actor"`
			Account  string  `json:"account"`
			From     *string `json:"from"`
			Snapshot string  `json:"snapshot"`
			Note     string  `json:"note"`
			At       int64   `json:"at"`
		}{key, "reconcile", w.Profile.ID, w.Profile.AccountID, nil, string(body), note, now})
		if err != nil {
			return err
		}
		view = orphanReconcilePreview{key, "reconcile", nil, digest, now + recordingCleanupReviewMs,
			[]any{}, []any{}, snapshot.findings(), snapshot.More, note, orphanReconcileExplanation}
		_, err = w.Exec("INSERT INTO recording_orphan_reviews VALUES (?,'reconcile',?,?,NULL,?,?,?,?,?,NULL,NULL)",
			key, w.Profile.ID, w.Profile.AccountID, string(body), digest, note, now, view.ExpiresAt)
		return err
	})
	return api.Response{Status: http.StatusCreated, Body: view}, err
}

type orphanReconcilePreview struct {
	ID          string   `json:"id"`
	Action      string   `json:"action"`
	OperationID *string  `json:"operationId"`
	Digest      string   `json:"digest"`
	ExpiresAt   int64    `json:"expiresAt"`
	Items       []any    `json:"items"`
	Skipped     []any    `json:"skipped"`
	Findings    []string `json:"findings"`
	More        bool     `json:"more"`
	Note        string   `json:"note"`
	Explanation string   `json:"explanation"`
}

func (s orphanReconciliationSnapshot) findings() []string {
	out := []string{}
	if s.Restored {
		out = append(out, "This database was restored from a backup.")
	}
	for _, operation := range s.Adopt {
		action := "staging"
		if operation.Action == "recover" {
			action = "recovery"
		}
		out = append(out, "An orphan "+action+" this database does not know will be recorded: "+orphanFindingCounts(operation.Items)+".")
	}
	for _, operation := range s.Settle {
		out = append(out, "An interrupted orphan operation: "+orphanFindingCounts(operation.Items)+".")
	}
	for _, operation := range s.Verify {
		out = append(out, "Private files of an earlier orphan operation were checked: "+orphanFindingCounts(operation.Items)+".")
	}
	switch count := len(s.Owners.Expired); count {
	case 0:
	case 1:
		out = append(out, "1 stopped orphan protection record will be released if no helper can still be running.")
	default:
		out = append(out, fmt.Sprintf("%d stopped orphan protection records will be released if no helper can still be running.", count))
	}
	switch n := s.Owners.Waiting; n {
	case 0:
	case 1:
		out = append(out, "1 orphan protection record has not expired yet; review again in a minute to release it.")
	default:
		out = append(out, fmt.Sprintf("%d orphan protection records have not expired yet; review again in a minute to release them.", n))
	}
	if s.More {
		out = append(out, "More earlier work remains; review reconciliation again afterwards.")
	}
	return out
}

func orphanFindingCounts(items []recordingcleanup.OrphanObservation) string {
	var private, published, missing, unknown int
	for _, item := range items {
		switch item.Location {
		case "private", "both":
			private++
		case "published":
			published++
		case "missing":
			missing++
		}
		if item.Outcome == "unknown" {
			unknown++
		}
	}
	return fmt.Sprintf("%d in private storage, %d published, %d missing, %d unconfirmed", private, published, missing, unknown)
}

func orphanReviewByID(s *api.Scope, action, id, digest string) (media.Row, error) {
	row, err := orphanOptionalRow(s, "recording_orphan_reviews",
		"SELECT * FROM recording_orphan_reviews WHERE id=? AND action=? AND profile_id=? AND account_id=?",
		id, action, s.Profile.ID, s.Profile.AccountID)
	switch {
	case err != nil:
		return nil, err
	case row == nil:
		return nil, api.Fail(404, "This review is unavailable.")
	case scanText(row, "digest") != digest:
		return nil, api.Fail(409, "This review changed. Review the current state again.")
	}
	return row, nil
}

type orphanReconcileReceipt struct {
	Operation  *string `json:"operation"`
	Reconciled int     `json:"reconciled"`
	Replayed   bool    `json:"replayed"`
}

func replayOrphanReconciliation(row media.Row) (orphanReconcileReceipt, error) {
	count, err := strconv.Atoi(scanText(row, "operation_id"))
	if err != nil || count < 0 {
		return orphanReconcileReceipt{}, api.Fail(503, "This receipt is unavailable.")
	}
	return orphanReconcileReceipt{Reconciled: count, Replayed: true}, nil
}

func (c *recordingCleanup) confirmOrphanReconcile(r *api.Request) (api.Response, error) {
	id := r.Param("review")
	if !fileeffects.ValidID(id) {
		return api.Response{}, api.Fail(404, "Unknown orphan media endpoint.")
	}
	input, err := orphanPolicyInput(r)
	if err != nil {
		return api.Response{}, err
	}
	digest, err := cleanupConfirmDigest(input)
	if err != nil {
		return api.Response{}, api.Fail(400, orphanFields)
	}
	var review media.Row
	err = r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		if _, err := orphanPolicyRow(s); err != nil {
			return err
		}
		var err error
		review, err = orphanReviewByID(s, "reconcile", id, digest)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if review["confirmed_at"].JS() != nil {
		receipt, err := replayOrphanReconciliation(review)
		return api.JSON(receipt), err
	}
	if api.Number(review["expires_at"].JS()) <= float64(r.Now()) {
		return api.Response{}, api.Fail(409, "This review expired. Review again.")
	}
	var reviewed orphanReconciliationSnapshot
	serialized := scanText(review, "snapshot")
	if len(serialized) > 1024*1024 || json.Unmarshal([]byte(serialized), &reviewed) != nil ||
		reviewed.Kind != "reconcile" || reviewed.Owners == nil {
		return api.Response{}, api.Fail(503, "This review is unavailable.")
	}
	archive, identity, err := c.lockOrphanArchive(r)
	if err != nil {
		return api.Response{}, err
	}
	defer archive.Close()
	retired, err := settleOrphanOwners(r, archive, reviewed.Owners.Expired, false)
	if err != nil {
		return api.Response{}, err
	}
	current, err := readOrphanReconciliation(r, archive)
	if err != nil {
		return api.Response{}, err
	}
	stored, err := orphanSnapshotDigest(reviewed)
	if err != nil {
		return api.Response{}, err
	}
	observed, err := orphanSnapshotDigest(current)
	if err != nil {
		return api.Response{}, err
	}
	refusal := api.Fail(409, "The archive or database changed since this review. Review again.")
	if stored != observed {
		return api.Response{}, refusal
	}
	var receipt orphanReconcileReceipt
	err = r.Write(func(w *api.Writing) error {
		if err := recordingAdmin(&w.Scope); err != nil {
			return err
		}
		row, err := orphanReviewByID(&w.Scope, "reconcile", id, digest)
		if err != nil {
			return err
		}
		if row["confirmed_at"].JS() != nil {
			receipt, err = replayOrphanReconciliation(row)
			return err
		}
		if api.Number(row["expires_at"].JS()) <= float64(w.Now()) {
			return api.Fail(409, "This review expired. Review again.")
		}
		nowArchive, err := orphanArchiveID(&w.Scope, c.root)
		if err != nil || nowArchive != identity || scanText(row, "snapshot") != serialized {
			return refusal
		}
		if err := archive.Check(); err != nil {
			return orphanArchiveError(err)
		}
		receipt.Reconciled, err = applyOrphanReconciliation(w, id, current, retired)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if err := r.Read(recordingAdmin); err != nil {
		return api.Response{}, err
	}
	return api.JSON(receipt), nil
}

func orphanMoveState(items []recordingcleanup.OrphanObservation) string {
	done := 0
	for _, item := range items {
		switch item.Outcome {
		case "pending", "unknown":
			return "unknown"
		case "staged", "returned", "matching":
			done++
		}
	}
	if done == len(items) {
		return "complete"
	}
	if done == 0 {
		return "not-moved"
	}
	return "partial"
}

func orphanAudit(w *api.Writing, kind string, operation, detail any) error {
	_, err := w.Exec("INSERT INTO recording_orphan_audit VALUES (?,?,?,?,?,?,?)", newID(), w.Now(), kind,
		operation, w.Profile.ID, w.Profile.AccountID, detail)
	return err
}

func adoptOrphanOperation(w *api.Writing, review string, a orphanAdoption) error {
	known, err := cleanupExists(w, "SELECT 1 FROM recording_orphan_operations WHERE id=?", a.Operation)
	if err != nil || known {
		return err
	}
	now := w.Now()
	if _, err := w.Exec("INSERT INTO recording_orphan_operations VALUES (?,?,1,?,?,?,?,?,?)",
		a.Operation, a.Action, review, a.From, w.Profile.ID, w.Profile.AccountID, "Recorded from the archive.", now); err != nil {
		return err
	}
	if _, err := w.Exec("INSERT INTO recording_orphan_progress VALUES (?,?,1,?)", a.Operation, orphanMoveState(a.Items), now); err != nil {
		return err
	}
	for ordinal, item := range a.Items {
		bytes, err := strconv.ParseInt(item.Identity.Size, 10, 64)
		if err != nil {
			return err
		}
		identity, err := jsjson.Marshal(item.Identity)
		if err != nil {
			return err
		}
		if _, err := w.Exec("INSERT INTO recording_orphan_operation_items VALUES (?,?,?,?,?,?,?)",
			a.Operation, ordinal, item.Hash, item.Owner, item.Item, string(identity), bytes); err != nil {
			return err
		}
		if _, err := w.Exec("INSERT INTO recording_orphan_outcomes VALUES (?,?,?,?,?)",
			a.Operation, item.Hash, item.Outcome, item.Location, now); err != nil {
			return err
		}
		if a.Action == "recover" && a.From != nil {
			if _, err := w.Exec("UPDATE recording_orphan_outcomes SET location=?,updated_at=? WHERE operation_id=? AND hash=?",
				item.Location, now, *a.From, item.Hash); err != nil {
				return err
			}
		}
	}
	return orphanAudit(w, "adopted", a.Operation, nil)
}

func settleOrphanOperation(w *api.Writing, op orphanSettlement, verify bool) error {
	now := w.Now()
	for _, item := range op.Items {
		if verify {
			if _, err := w.Exec("UPDATE recording_orphan_outcomes SET location=?,updated_at=? WHERE operation_id=? AND hash=?",
				item.Location, now, op.Operation, item.Hash); err != nil {
				return err
			}
		} else if _, err := w.Exec("UPDATE recording_orphan_outcomes SET outcome=?,location=?,updated_at=? WHERE operation_id=? AND hash=?",
			item.Outcome, item.Location, now, op.Operation, item.Hash); err != nil {
			return err
		}
	}
	if verify {
		if _, err := w.Exec("UPDATE recording_orphan_progress SET verified=1,updated_at=? WHERE operation_id=?", now, op.Operation); err != nil {
			return err
		}
		return orphanAudit(w, "verified", op.Operation, nil)
	}
	if _, err := w.Exec("UPDATE recording_orphan_progress SET state=?,verified=1,updated_at=? WHERE operation_id=?",
		orphanMoveState(op.Items), now, op.Operation); err != nil {
		return err
	}
	return orphanAudit(w, "settled", op.Operation, nil)
}

func applyOrphanReconciliation(w *api.Writing, review string, snapshot orphanReconciliationSnapshot, retired int) (int, error) {
	for _, operation := range snapshot.Adopt {
		if err := adoptOrphanOperation(w, review, operation); err != nil {
			return 0, err
		}
	}
	for _, operation := range snapshot.Settle {
		if err := settleOrphanOperation(w, operation, false); err != nil {
			return 0, err
		}
	}
	for _, operation := range snapshot.Verify {
		if err := settleOrphanOperation(w, operation, true); err != nil {
			return 0, err
		}
	}
	if snapshot.Restored && !snapshot.More {
		if _, err := w.Exec("DELETE FROM settings WHERE key='recording_orphan_restored'"); err != nil {
			return 0, err
		}
	}
	count := len(snapshot.Adopt) + len(snapshot.Settle) + len(snapshot.Verify)
	if _, err := w.Exec("UPDATE recording_orphan_reviews SET confirmed_at=?,operation_id=? WHERE id=? AND confirmed_at IS NULL",
		w.Now(), strconv.Itoa(count), review); err != nil {
		return 0, err
	}
	detail, err := jsjson.Marshal(struct {
		Adopted  int `json:"adopted"`
		Settled  int `json:"settled"`
		Verified int `json:"verified"`
		Retired  int `json:"retired"`
	}{len(snapshot.Adopt), len(snapshot.Settle), len(snapshot.Verify), retired})
	if err != nil {
		return 0, err
	}
	return count, orphanAudit(w, "reconciled", nil, string(detail))
}
