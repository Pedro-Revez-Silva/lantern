package routes

import (
	"errors"
	"fmt"
	"slices"
	"strconv"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/recordingcleanup"
)

const orphanPurgeReconcileExplanation = "Reconciliation records what the archive shows after a restart, crash or restore. It deletes, moves and retries nothing. Unconfirmed removals stay unconfirmed, and protection records of stopped work are released only when no helper can still be running."

type orphanPurgeObservation struct {
	recordingcleanup.JournalItem
	Outcome string `json:"outcome"`
}

type orphanPurgeAdoption struct {
	Operation string                   `json:"operation"`
	From      string                   `json:"from"`
	FirstAt   int64                    `json:"firstAt"`
	Items     []orphanPurgeObservation `json:"items"`
}

type orphanPurgeSettlement struct {
	Operation string                   `json:"operation"`
	Items     []orphanPurgeObservation `json:"items"`
}

type orphanPurgeReconcileSnapshot struct {
	Kind     string                  `json:"kind"`
	Restored bool                    `json:"restored"`
	Adopt    []orphanPurgeAdoption   `json:"adopt"`
	Deferred int                     `json:"deferred"`
	Settle   []orphanPurgeSettlement `json:"settle"`
	Verify   []orphanPurgeSettlement `json:"verify"`
	Owners   *orphanOwnerReview      `json:"owners"`
	More     bool                    `json:"more"`
}

func knownCleanupJournal(q recordingQueries, op string) (bool, error) {
	for _, format := range []recordingcleanup.JournalFormat{recordingcleanup.OrphanFormat, recordingcleanup.OrphanPurgeFormat, recordingcleanup.PurgeFormat, recordingcleanup.ReturnFormat} {
		found, err := purgeJournalKnown(q, op, format)
		if found || err != nil {
			return found, err
		}
	}
	return false, nil
}

func observeOrphanPurgeItems(archive *recordingcleanup.Archive, op string, plan []recordingcleanup.JournalItem) []orphanPurgeObservation {
	out := make([]orphanPurgeObservation, 0, len(plan))
	observed, err := archive.RecoverOrphanPurge(op, plan)
	for i, item := range plan {
		outcome := "unknown"
		if err == nil && i < len(observed) && observed[i].Hash == item.Hash {
			outcome = observed[i].State
		}
		out = append(out, orphanPurgeObservation{item, outcome})
	}
	return out
}

func (c *recordingCleanup) observeOrphanPurgeReconciliation(s *api.Scope, archive *recordingcleanup.Archive) (orphanPurgeReconcileSnapshot, error) {
	out := orphanPurgeReconcileSnapshot{Kind: "reconcile", Adopt: []orphanPurgeAdoption{}, Settle: []orphanPurgeSettlement{},
		Verify: []orphanPurgeSettlement{}, Owners: &orphanOwnerReview{Expired: []string{}}}
	unknown, more, err := archive.UnknownOrphanJournalStates(recordingcleanup.OrphanPurgeFormat, func(op string) (bool, error) {
		return knownCleanupJournal(s, op)
	})
	if err != nil {
		return out, purgeJournalError(err)
	}
	out.More = more
	for _, state := range unknown {
		plan := state.Begin.(*recordingcleanup.OrphanPurgeBegin)
		stage, err := orphanPurgeStage(s, plan.From)
		if err != nil {
			return out, err
		}
		if stage == nil {
			out.Deferred++
			continue
		}
		out.Adopt = append(out.Adopt, orphanPurgeAdoption{state.Operation, plan.From, state.FirstAt, observeOrphanPurgeItems(archive, state.Operation, plan.Items)})
	}
	for _, unverified := range []bool{false, true} {
		ids, err := c.orphanPurgeInterrupted(s, unverified, 33)
		if err != nil {
			return out, err
		}
		out.More = out.More || len(ids) > 32
		for _, id := range ids[:min(32, len(ids))] {
			rows, err := orphanPurgeItemRows(s, id)
			if err != nil {
				return out, err
			}
			items := make([]recordingcleanup.JournalItem, 0, len(rows))
			receipts := make([]orphanPurgeObservation, 0, len(rows))
			for _, row := range rows {
				item, ok := purgePrivateItem(row, "item")
				if !ok {
					return out, api.Fail(503, "Orphan media removal evidence is unreadable. Nothing was changed.")
				}
				items = append(items, item)
				receipts = append(receipts, orphanPurgeObservation{item, scanText(row, "outcome")})
			}
			if unverified {
				out.Verify = append(out.Verify, orphanPurgeSettlement{id, receipts})
			} else {
				out.Settle = append(out.Settle, orphanPurgeSettlement{id, observeOrphanPurgeItems(archive, id, items)})
			}
		}
	}
	owners, err := c.orphanPurgeStoppedOwners(s)
	if err != nil {
		return out, err
	}
	out.More = out.More || len(owners) > 32
	for _, owner := range owners[:min(33, len(owners))] {
		op := scanText(owner, "operation")
		if api.Number(owner["lease_until"].JS()) > float64(s.Now()) {
			out.Owners.Waiting++
		} else if len(out.Owners.Expired) < 32 && !slices.Contains(out.Owners.Expired, op) {
			out.Owners.Expired = append(out.Owners.Expired, op)
		}
	}
	out.Restored, err = cleanupExists(s, "SELECT 1 FROM settings WHERE key='recording_orphan_purge_restored'")
	return out, err
}

func orphanPurgeTally(rows []orphanPurgeObservation) string {
	var removed, retained, unknown int
	for _, row := range rows {
		switch row.Outcome {
		case "removed":
			removed++
		case "retained":
			retained++
		case "unknown":
			unknown++
		}
	}
	return fmt.Sprintf("%d confirmed removed, %d still private, %d unconfirmed", removed, retained, unknown)
}

func (s orphanPurgeReconcileSnapshot) findings() []string {
	lines := []string{}
	if s.Restored {
		lines = append(lines, "This database was restored from a backup.")
	}
	for _, a := range s.Adopt {
		lines = append(lines, "A removal this database does not know will be recorded: "+orphanPurgeTally(a.Items)+".")
	}
	if s.Deferred > 0 {
		lines = append(lines, fmt.Sprintf("%d removal%s of a staging this database does not know yet: review orphan reconciliation first, then this again.", s.Deferred, purgePlural(s.Deferred)))
	}
	for _, o := range s.Settle {
		lines = append(lines, "An interrupted removal: "+orphanPurgeTally(o.Items)+".")
	}
	for _, o := range s.Verify {
		lines = append(lines, "Results of an earlier removal were checked again: "+orphanPurgeTally(o.Items)+".")
	}
	if count := len(s.Owners.Expired); count > 0 {
		lines = append(lines, fmt.Sprintf("%d stopped removal protection record%s will be released if no helper can still be running.", count, purgePlural(count)))
	}
	if count := s.Owners.Waiting; count > 0 {
		if count == 1 {
			lines = append(lines, "1 removal protection record has not expired yet; review again in a minute to release it.")
		} else {
			lines = append(lines, fmt.Sprintf("%d removal protection records have not expired yet; review again in a minute to release them.", count))
		}
	}
	if s.More {
		lines = append(lines, "More earlier work remains; review reconciliation again afterwards.")
	}
	return append(lines, "Nothing is deleted, moved or retried.")
}

func (c *recordingCleanup) previewOrphanPurgeReconcile(r *api.Request, input *jsjson.Object) (api.Response, error) {
	note, err := purgeReviewNote(input, 0)
	if err != nil {
		return api.Response{}, api.Fail(400, orphanPurgeFields)
	}
	if err := c.settleOrphanPurgePolicy(r); err != nil {
		return api.Response{}, err
	}
	archive, err := orphanPurgeLayout(r, c)
	if err != nil {
		return api.Response{}, err
	}
	defer archive.Close()
	var snapshot orphanPurgeReconcileSnapshot
	err = r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		var err error
		snapshot, err = c.observeOrphanPurgeReconciliation(s, archive)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if !snapshot.Restored && len(snapshot.Adopt)+len(snapshot.Settle)+len(snapshot.Verify)+len(snapshot.Owners.Expired) == 0 {
		message := "Nothing needs removal reconciliation."
		if snapshot.Owners.Waiting != 0 {
			message = "Stopped removal protection records have not expired yet. Try again in a minute."
		} else if snapshot.Deferred != 0 {
			message = "Review orphan reconciliation first; removals of stagings this database does not know wait for it."
		}
		return api.Response{}, api.Fail(409, message)
	}
	view := orphanPurgeReviewView{Action: "reconcile", Items: []orphanPurgeReviewItem{}, Skipped: []orphanPurgeSkipped{},
		Findings: snapshot.findings(), More: snapshot.More, Note: note, Explanation: orphanPurgeReconcileExplanation}
	err = r.Write(func(w *api.Writing) error {
		return createOrphanPurgeReview(w, &view, snapshot)
	})
	return purgeResponse(201, view, err)
}

func (c *recordingCleanup) orphanPurgeReconcileReplay(r *api.Request, value string) (api.Response, error) {
	count, err := strconv.Atoi(value)
	if err != nil || count < 0 {
		return api.Response{}, api.Fail(503, "This receipt is unavailable.")
	}
	return c.orphanPurgeReceipt(r, "", &count, true, true)
}

func (c *recordingCleanup) confirmOrphanPurgeReconcile(r *api.Request, id, digest string) (api.Response, error) {
	var review media.Row
	if err := r.Read(func(s *api.Scope) error {
		var err error
		review, err = loadOrphanPurgeReview(s, "reconcile", id, digest)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	if review["confirmed_at"].JS() != nil {
		return c.orphanPurgeReconcileReplay(r, scanText(review, "operation_id"))
	}
	if api.Number(review["expires_at"].JS()) <= float64(r.Now()) {
		return api.Response{}, api.Fail(409, "This review expired. Review again.")
	}
	serial := scanText(review, "snapshot")
	var reviewed orphanPurgeReconcileSnapshot
	if err := readPurgeReviewSnapshot(serial, &reviewed); err != nil {
		return api.Response{}, err
	}
	if reviewed.Kind != "reconcile" || reviewed.Owners == nil {
		return api.Response{}, api.Fail(503, "This review is unavailable.")
	}
	archive, err := orphanPurgeLayout(r, c)
	if err != nil {
		return api.Response{}, err
	}
	defer archive.Close()
	expired := reviewed.Owners.Expired
	reviewed.Owners = nil
	changed := api.Fail(409, "The archive or database changed since this review. Review again.")
	if err := r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		current, err := c.observeOrphanPurgeReconciliation(s, archive)
		if err != nil {
			return err
		}
		current.Owners = nil
		before, err := jsjson.Marshal(reviewed)
		if err != nil {
			return err
		}
		same, err := exactPurgeReview(current, string(before))
		if err != nil {
			return err
		}
		if !same {
			return changed
		}
		reviewed = current
		return nil
	}); err != nil {
		return api.Response{}, err
	}
	retired, err := settleOrphanOwners(r, archive, expired, true)
	if err != nil {
		return api.Response{}, err
	}
	count := len(reviewed.Adopt) + len(reviewed.Settle) + len(reviewed.Verify)
	err = r.Write(func(w *api.Writing) error {
		current, err := loadOrphanPurgeReview(&w.Scope, "reconcile", id, digest)
		if err != nil {
			return err
		}
		if current["confirmed_at"].JS() != nil {
			return purgeReplay{scanText(current, "operation_id")}
		}
		if api.Number(current["expires_at"].JS()) <= float64(w.Now()) {
			return api.Fail(409, "This review expired. Review again.")
		}
		if scanText(current, "snapshot") != serial {
			return changed
		}
		if err := archive.Check(); err != nil {
			return orphanArchiveError(err)
		}
		return applyOrphanPurgeReconciliation(w, id, reviewed, retired, count)
	})
	var replay purgeReplay
	if errors.As(err, &replay) {
		return c.orphanPurgeReconcileReplay(r, replay.operation)
	}
	if err != nil {
		return api.Response{}, err
	}
	return c.orphanPurgeReceipt(r, "", &count, false, true)
}

func applyOrphanPurgeReconciliation(w *api.Writing, review string, snapshot orphanPurgeReconcileSnapshot, retired, count int) error {
	for _, adopt := range snapshot.Adopt {
		if err := adoptOrphanPurge(w, review, adopt); err != nil {
			return err
		}
	}
	for _, entry := range snapshot.Settle {
		if err := settleOrphanPurge(w, entry, false); err != nil {
			return err
		}
	}
	for _, entry := range snapshot.Verify {
		if err := settleOrphanPurge(w, entry, true); err != nil {
			return err
		}
	}
	if snapshot.Restored && !snapshot.More && snapshot.Deferred == 0 {
		if _, err := w.Exec("DELETE FROM settings WHERE key='recording_orphan_purge_restored'"); err != nil {
			return err
		}
	}
	if _, err := w.Exec("UPDATE recording_orphan_purge_reviews SET confirmed_at=?,operation_id=? WHERE id=? AND confirmed_at IS NULL", w.Now(), strconv.Itoa(count), review); err != nil {
		return err
	}
	detail := jsjson.NewObject()
	detail.Set("adopted", len(snapshot.Adopt))
	detail.Set("deferred", snapshot.Deferred)
	detail.Set("settled", len(snapshot.Settle))
	detail.Set("verified", len(snapshot.Verify))
	detail.Set("retired", retired)
	encoded, err := jsjson.Marshal(detail)
	if err != nil {
		return err
	}
	return orphanPurgeAudit(w, "reconciled", nil, w.Profile.ID, w.Profile.AccountID, string(encoded))
}

func adoptOrphanPurge(w *api.Writing, review string, adopt orphanPurgeAdoption) error {
	op, stage := adopt.Operation, adopt.From
	if _, err := w.Exec("INSERT INTO recording_orphan_purge_operations VALUES (?,?,1,?,?,?,?,?)", op, stage, review,
		w.Profile.ID, w.Profile.AccountID, "Recorded from the archive.", w.Now()); err != nil {
		return err
	}
	for i, item := range adopt.Items {
		row, err := firstRow(w, "SELECT bytes FROM recording_orphan_operation_items WHERE operation_id=? AND hash=?", stage, item.Hash)
		if err != nil {
			return err
		}
		bytes, err := strconv.ParseInt(item.Identity.Size, 10, 64)
		if err != nil {
			return purgeJournalError(err)
		}
		if row != nil {
			bytes = int64(api.Number(row["bytes"].JS()))
		}
		if err := insertOrphanPurgeItem(w, op, i, item.JournalItem, bytes, item.Outcome); err != nil {
			return err
		}
		if err := orphanPurgeTombstone(w, stage, item.Hash, item.Outcome); err != nil {
			return err
		}
	}
	rows, err := orphanPurgeItemRows(w, op)
	if err != nil {
		return err
	}
	if _, err := w.Exec("INSERT INTO recording_orphan_purge_progress VALUES (?,?,1,?)", op, orphanPurgeOverall(rows), w.Now()); err != nil {
		return err
	}
	return orphanPurgeAudit(w, "adopted", op, w.Profile.ID, w.Profile.AccountID, nil)
}

func settleOrphanPurge(w *api.Writing, entry orphanPurgeSettlement, verify bool) error {
	op, err := orphanPurgeRow(w, entry.Operation)
	if err != nil {
		return err
	}
	if op == nil {
		return api.Fail(409, "The archive or database changed since this review. Review again.")
	}
	stage := scanText(op, "stage_operation_id")
	if !verify {
		for _, item := range entry.Items {
			if _, err := w.Exec("UPDATE recording_orphan_purge_outcomes SET outcome=?,updated_at=? WHERE operation_id=? AND hash=? AND outcome='pending'",
				item.Outcome, w.Now(), entry.Operation, item.Hash); err != nil {
				return err
			}
		}
	}
	rows, err := orphanPurgeItemRows(w, entry.Operation)
	if err != nil {
		return err
	}
	for _, row := range rows {
		if err := orphanPurgeTombstone(w, stage, scanText(row, "hash"), scanText(row, "outcome")); err != nil {
			return err
		}
	}
	kind := "settled"
	if verify {
		kind = "verified"
		_, err = w.Exec("UPDATE recording_orphan_purge_progress SET verified=1,updated_at=? WHERE operation_id=?", w.Now(), entry.Operation)
	} else {
		_, err = w.Exec("UPDATE recording_orphan_purge_progress SET state=?,verified=1,updated_at=? WHERE operation_id=?", orphanPurgeOverall(rows), w.Now(), entry.Operation)
	}
	if err != nil {
		return err
	}
	return orphanPurgeAudit(w, kind, entry.Operation, w.Profile.ID, w.Profile.AccountID, nil)
}
