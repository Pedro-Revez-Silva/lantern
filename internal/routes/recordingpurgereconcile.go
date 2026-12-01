package routes

import (
	"cmp"
	"errors"
	"fmt"
	"os"
	"slices"
	"strconv"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/recordingcleanup"
)

const purgeReconcileExplanation = "Compare the recording archive with this database and record what actually happened to earlier removals. This never deletes, moves or restores media and cannot bring deleted media back. Interrupted removals are settled from what is observed; unconfirmed results stay unknown."
const orphanPurgeJournalUnknown = "An orphan media removal journal this database does not know needs removal reconciliation (Automation → Permanent removal of staged orphans) first. Nothing was changed."
const orphanJournalUnknown = "An orphan media journal this database does not know needs orphan reconciliation (Automation → Recording orphans) first. Nothing was changed."

type purgeObservedItem struct {
	recordingcleanup.JournalItem
	Observed string `json:"observed"`
}

type purgeAdoption struct {
	Operation  string              `json:"operation"`
	Action     string              `json:"action"`
	From       *string             `json:"from"`
	Recordings []string            `json:"recordings"`
	Items      []purgeObservedItem `json:"items"`
}

type purgeAssetResult struct {
	Hash     string `json:"hash"`
	Observed string `json:"observed"`
}

type purgeSettlement struct {
	Operation string             `json:"operation"`
	Items     []purgeAssetResult `json:"items"`
}

type purgeOwnerRetirement struct {
	Claim     string `json:"claim"`
	Owner     string `json:"owner"`
	Resources string `json:"resources"`
}

type purgeReconcileSnapshot struct {
	Kind     string                  `json:"kind"`
	Restored bool                    `json:"restored"`
	Adopt    []purgeAdoption         `json:"adopt"`
	Settle   []purgeSettlement       `json:"settle"`
	Retire   []purgeOwnerRetirement  `json:"retire"`
	Returns  returnReconcileSnapshot `json:"returns"`
}

func purgeJournalKnown(q recordingQueries, op string, format recordingcleanup.JournalFormat) (bool, error) {
	table := ""
	switch format {
	case recordingcleanup.PurgeFormat:
		table = "recording_purge_operations"
	case recordingcleanup.ReturnFormat, recordingcleanup.MultipleReturnFormat:
		table = "recording_purge_returns"
	case recordingcleanup.OrphanFormat:
		table = "recording_orphan_operations"
	case recordingcleanup.OrphanPurgeFormat:
		table = "recording_orphan_purge_operations"
	}
	if table == "" {
		return false, nil
	}
	row, err := orphanOptionalRow(q, table, "SELECT id FROM "+table+" WHERE id=?", op)
	return row != nil, err
}

func (c *recordingCleanup) assertPurgeJournalsKnown(r *api.Request, archive *recordingcleanup.Archive) error {
	ops, err := archive.Journals()
	if err != nil {
		return orphanArchiveError(err)
	}
	ahead, orphans, orphanRemovals := false, false, false
	err = r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		for _, op := range ops {
			known := false
			for _, format := range []recordingcleanup.JournalFormat{recordingcleanup.PurgeFormat, recordingcleanup.ReturnFormat, recordingcleanup.OrphanFormat, recordingcleanup.OrphanPurgeFormat} {
				found, err := purgeJournalKnown(s, op, format)
				if err != nil {
					return err
				}
				known = known || found
			}
			if known {
				continue
			}
			format, err := archive.JournalFormat(op)
			if err != nil {
				return purgeJournalError(err)
			}
			switch format {
			case recordingcleanup.OrphanFormat, recordingcleanup.OrphanPurgeFormat:
				if _, err := archive.ReadJournal(op, format); err != nil {
					return purgeJournalError(err)
				}
				orphans = orphans || format == recordingcleanup.OrphanFormat
				orphanRemovals = orphanRemovals || format == recordingcleanup.OrphanPurgeFormat
			default:
				ahead = true
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	c.markPurgeJournalAhead(ahead)
	switch {
	case ahead:
		return purgeRefusal("reconcile-required")
	case orphans:
		return api.Fail(409, orphanJournalUnknown)
	case orphanRemovals:
		return api.Fail(409, orphanPurgeJournalUnknown)
	default:
		return nil
	}
}

func purgeJournalError(err error) error {
	if errors.Is(err, recordingcleanup.ErrArchiveBusy) || errors.Is(err, recordingcleanup.ErrArchiveOwnership) || errors.Is(err, recordingcleanup.ErrLayout) {
		return orphanArchiveError(err)
	}
	return api.Fail(503, "Recording removal journal is unreadable; it was preserved.")
}

func purgePrivateItem(row media.Row, itemColumn string) (recordingcleanup.JournalItem, bool) {
	out := recordingcleanup.JournalItem{Hash: scanText(row, "hash"), Owner: scanText(row, "owner"), Item: scanText(row, itemColumn)}
	err := readPurgeReviewSnapshot(scanText(row, "identity"), &out.Identity)
	return out, err == nil && out.Valid()
}

func validateOrphanPurgeDependency(q recordingQueries, state *recordingcleanup.JournalState) error {
	known, err := purgeJournalKnown(q, state.Operation, state.Format)
	if err != nil || !known {
		return err
	}
	var expected []recordingcleanup.JournalItem
	var message string
	switch plan := state.Begin.(type) {
	case *recordingcleanup.OrphanBegin:
		message = "An orphan media journal does not match this database; it was preserved."
		row, err := firstRow(q, "SELECT action,from_operation_id FROM recording_orphan_operations WHERE id=?", state.Operation)
		if err != nil {
			return err
		}
		var from any
		if plan.From != nil {
			from = *plan.From
		}
		if row == nil || scanText(row, "action") != plan.Action || row["from_operation_id"].JS() != from {
			return api.Fail(503, message)
		}
		expected, err = orphanOperationItems(q, state.Operation)
		if err != nil {
			return err
		}
		if !slices.Equal(expected, plan.Items) {
			return api.Fail(503, message)
		}
	case *recordingcleanup.OrphanPurgeBegin:
		message = "An orphan media removal journal does not match this database; it was preserved."
		row, err := firstRow(q, "SELECT stage_operation_id FROM recording_orphan_purge_operations WHERE id=?", state.Operation)
		if err != nil {
			return err
		}
		if scanText(row, "stage_operation_id") != plan.From {
			return api.Fail(503, message)
		}
		items, err := scanRows(q, "SELECT * FROM recording_orphan_purge_items WHERE operation_id=? ORDER BY ordinal", state.Operation)
		if err != nil {
			return err
		}
		for _, row := range items {
			item, ok := purgePrivateItem(row, "item")
			if !ok {
				return api.Fail(503, message)
			}
			expected = append(expected, item)
		}
		if !slices.Equal(expected, plan.Items) {
			return api.Fail(503, message)
		}
	}
	return nil
}

func (c *recordingCleanup) observePurgeReconciliation(s *api.Scope, archive *recordingcleanup.Archive) (purgeReconcileSnapshot, error) {
	out := purgeReconcileSnapshot{Kind: "reconcile", Adopt: []purgeAdoption{}, Settle: []purgeSettlement{}, Retire: []purgeOwnerRetirement{}}
	ops, err := archive.Journals()
	if err != nil {
		return out, orphanArchiveError(err)
	}
	journals := map[string]*recordingcleanup.JournalState{}
	var removals, returns []*recordingcleanup.JournalState
	for _, op := range ops {
		format, err := archive.JournalFormat(op)
		if err != nil {
			return out, purgeJournalError(err)
		}
		state, err := archive.ReadJournal(op, format)
		if err != nil {
			return out, purgeJournalError(err)
		}
		switch format {
		case recordingcleanup.PurgeFormat:
			removals = append(removals, state)
			journals[op] = state
		case recordingcleanup.ReturnFormat, recordingcleanup.MultipleReturnFormat:
			returns = append(returns, state)
		default:
			if err := validateOrphanPurgeDependency(s, state); err != nil {
				return out, err
			}
		}
	}
	slices.SortFunc(removals, purgeJournalOrder)
	for _, state := range removals {
		known, err := purgeJournalKnown(s, state.Operation, state.Format)
		if err != nil {
			return out, err
		}
		if known {
			continue
		}
		begin := state.Begin.(*recordingcleanup.PurgeBegin)
		adopt := purgeAdoption{state.Operation, begin.Action, begin.From, begin.Recordings, []purgeObservedItem{}}
		for _, hash := range state.PurgeOrder {
			item := state.PurgeItems[hash]
			adopt.Items = append(adopt.Items, purgeObservedItem{item.JournalItem, archive.ObservePurge(item, state.Receipts[hash] == "removed")})
		}
		out.Adopt = append(out.Adopt, adopt)
	}
	rows, err := scanRows(s, "SELECT operation_id FROM recording_purge_progress WHERE state IN ('running','interrupted') ORDER BY operation_id")
	if err != nil {
		return out, err
	}
	for _, row := range rows {
		op := scanText(row, "operation_id")
		if c.activePurge(op) {
			continue
		}
		items, err := purgeOperationAssets(s, op)
		if err != nil {
			return out, err
		}
		settle := purgeSettlement{op, []purgeAssetResult{}}
		journal := journals[op]
		for _, asset := range items {
			hash := scanText(asset, "hash")
			outcome := observePurgeSettlement(archive, journal, asset)
			settle.Items = append(settle.Items, purgeAssetResult{hash, outcome})
		}
		out.Settle = append(out.Settle, settle)
	}
	owners, err := c.purgeStoppedOwners(s)
	if err != nil {
		return out, err
	}
	for _, row := range owners {
		if api.Number(row["lease_until"].JS()) <= float64(s.Now()) {
			out.Retire = append(out.Retire, purgeOwnerRetirement{scanText(row, "claim_id"), scanText(row, "owner"), scanText(row, "resources")})
		}
	}
	out.Returns, err = c.observeReturnReconciliation(s, archive, returns)
	if err != nil {
		return out, err
	}
	out.Restored, err = purgeRestored(s)
	return out, err
}

func purgeJournalOrder(a, b *recordingcleanup.JournalState) int {
	if a.FirstAt != b.FirstAt {
		return cmp.Compare(a.FirstAt, b.FirstAt)
	}
	return cmp.Compare(a.Operation, b.Operation)
}

func observePurgeSettlement(archive *recordingcleanup.Archive, journal *recordingcleanup.JournalState, row media.Row) string {
	hash := scanText(row, "hash")
	if journal != nil {
		if entry, ok := journal.PurgeItems[hash]; ok {
			planned, ok := purgePrivateItem(row, "item_id")
			if !ok || planned != entry.JournalItem {
				return "unknown"
			}
			return archive.ObservePurge(entry, journal.Receipts[hash] == "removed")
		}
	}
	outcome := scanText(row, "outcome")
	if slices.Contains([]string{"shared", "in-use", "missing", "unknown", "removed"}, outcome) {
		return outcome
	}
	if row["owner"].JS() != nil || row["item_id"].JS() != nil || row["identity"].JS() != nil {
		item, ok := purgePrivateItem(row, "item_id")
		if !ok {
			return "unknown"
		}
		return archive.ObservePurge(recordingcleanup.PurgeItem{JournalItem: item, Stage: "asset"}, false)
	}
	_, err := archive.PublishedBytes(hash)
	switch {
	case err == nil:
		return "retained"
	case errors.Is(err, os.ErrNotExist):
		return "missing"
	default:
		return "unknown"
	}
}

func (s purgeReconcileSnapshot) findings() []string {
	findings := []string{}
	if s.Restored {
		findings = append(findings, "This database was restored from a backup; recovery of hidden media resumes after reconciliation.")
	}
	for _, row := range s.Adopt {
		var removed, unknown int
		for _, item := range row.Items {
			switch item.Observed {
			case "removed":
				removed++
			case "unknown":
				unknown++
			}
		}
		findings = append(findings, fmt.Sprintf("An earlier removal of %d recording%s this database does not know: %d media item%s removed, %d unconfirmed. It will be recorded; nothing comes back.",
			len(row.Recordings), purgePlural(len(row.Recordings)), removed, purgePlural(removed), unknown))
	}
	for _, row := range s.Settle {
		var removed, unknown int
		for _, item := range row.Items {
			switch item.Observed {
			case "removed":
				removed++
			case "unknown":
				unknown++
			}
		}
		findings = append(findings, fmt.Sprintf("An interrupted removal: %d media item%s confirmed removed, %d unconfirmed, the rest kept.", removed, purgePlural(removed), unknown))
	}
	findings = append(findings, s.Returns.findings()...)
	if len(s.Retire) > 0 {
		findings = append(findings, fmt.Sprintf("%d stopped removal protection record%s will be released.", len(s.Retire), purgePlural(len(s.Retire))))
	}
	return findings
}

func purgePlural(count int) string {
	if count == 1 {
		return ""
	}
	return "s"
}

func (c *recordingCleanup) previewPurgeReconcile(r *api.Request, input any) (api.Response, error) {
	obj, ok := input.(*jsjson.Object)
	if !ok {
		return api.Response{}, api.Fail(400, purgeFields)
	}
	note, err := purgeReviewNote(obj, 0)
	if err != nil {
		return api.Response{}, err
	}
	archive, err := c.openPurgeArchive(r)
	if err != nil {
		return api.Response{}, err
	}
	defer archive.Close()
	var snapshot purgeReconcileSnapshot
	if err := r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		var err error
		snapshot, err = c.observePurgeReconciliation(s, archive)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	c.markPurgeJournalAhead(len(snapshot.Adopt)+len(snapshot.Returns.Adopt) > 0)
	if !snapshot.Restored && len(snapshot.Adopt)+len(snapshot.Settle)+len(snapshot.Retire)+len(snapshot.Returns.Adopt)+len(snapshot.Returns.Settle) == 0 {
		return api.Response{}, api.Fail(409, "Nothing needs reconciliation.")
	}
	view := freshPurgeReview("reconcile", note, nil, purgeReconcileExplanation)
	view.Findings = snapshot.findings()
	err = r.Write(func(w *api.Writing) error {
		return createPurgeReview(w, &view, snapshot)
	})
	return purgeResponse(201, view, err)
}

func (c *recordingCleanup) confirmPurgeReconcile(r *api.Request, id, digest string) (api.Response, error) {
	var review media.Row
	if err := r.Read(func(s *api.Scope) error {
		var err error
		review, err = loadPurgeReview(s, "reconcile", id, digest)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	if review["confirmed_at"].JS() != nil {
		count, err := strconv.Atoi(scanText(review, "operation_id"))
		if err != nil || count < 0 {
			return api.Response{}, api.Fail(503, "This receipt is unavailable.")
		}
		return c.purgeReceipt(r, "", &count, true, true)
	}
	archive, err := c.openPurgeArchive(r)
	if err != nil {
		return api.Response{}, err
	}
	defer archive.Close()
	var snapshot purgeReconcileSnapshot
	changed := api.Fail(409, "The archive or database changed since this review. Review again.")
	if err := r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		current, err := c.observePurgeReconciliation(s, archive)
		if err != nil {
			return err
		}
		same, err := exactPurgeReview(current, scanText(review, "snapshot"))
		if err != nil {
			return err
		}
		if !same {
			return changed
		}
		snapshot = current
		return nil
	}); err != nil {
		return api.Response{}, err
	}
	count := len(snapshot.Adopt) + len(snapshot.Settle) + len(snapshot.Returns.Adopt) + len(snapshot.Returns.Settle)
	err = r.Write(func(w *api.Writing) error {
		current, err := checkedPurgeReview(&w.Scope, "reconcile", id, digest)
		if err != nil {
			return err
		}
		if scanText(current, "snapshot") != scanText(review, "snapshot") {
			return changed
		}
		if err := archive.Check(); err != nil {
			return orphanArchiveError(err)
		}
		return applyPurgeReconciliation(w, id, snapshot, count)
	})
	var replay purgeReplay
	if errors.As(err, &replay) {
		actual, parseErr := strconv.Atoi(replay.operation)
		if parseErr != nil || actual < 0 {
			return api.Response{}, api.Fail(503, "This receipt is unavailable.")
		}
		return c.purgeReceipt(r, "", &actual, true, true)
	}
	if err != nil {
		return api.Response{}, err
	}
	c.markPurgeJournalAhead(false)
	return c.purgeReceipt(r, "", &count, false, true)
}

func applyPurgeReconciliation(w *api.Writing, id string, snapshot purgeReconcileSnapshot, count int) error {
	at := w.Now()
	operations := []string{}
	for _, a := range snapshot.Adopt {
		if err := adoptPurgeOperation(w, id, a); err != nil {
			return err
		}
		operations = append(operations, a.Operation)
	}
	for _, s := range snapshot.Settle {
		for _, item := range s.Items {
			if _, err := w.Exec("UPDATE recording_purge_assets SET outcome=?,updated_at=? WHERE operation_id=? AND hash=?", item.Observed, at, s.Operation, item.Hash); err != nil {
				return err
			}
		}
		operations = append(operations, s.Operation)
	}
	for _, owner := range snapshot.Retire {
		actual, err := purgeClaimResources(w, owner.Claim)
		if err != nil {
			return err
		}
		if actual != owner.Resources || !fileeffects.ValidID(owner.Claim) || !fileeffects.ValidID(owner.Owner) {
			return api.Fail(409, "A removal protection record changed. Review again.")
		}
		res, err := w.Exec("DELETE FROM media_claims WHERE id=? AND owner=? AND kind='lifecycle' AND lease_until<=?", owner.Claim, owner.Owner, at)
		if err != nil {
			return err
		}
		deleted, err := res.RowsAffected()
		if err != nil {
			return err
		}
		if deleted != 1 {
			return api.Fail(409, "A removal protection record changed. Review again.")
		}
		if err := purgeAudit(w, "owner-retired", nil, nil, w.Profile.ID, w.Profile.AccountID, owner.Claim); err != nil {
			return err
		}
	}
	if err := applyReturnReconciliation(w, id, snapshot.Returns); err != nil {
		return err
	}
	if _, err := w.Exec("DELETE FROM settings WHERE key='recording_purge_restored'"); err != nil {
		return err
	}
	if _, err := w.Exec("UPDATE recording_purge_reviews SET confirmed_at=?,operation_id=? WHERE id=? AND confirmed_at IS NULL", at, strconv.Itoa(count), id); err != nil {
		return err
	}
	detail := jsjson.NewObject()
	detail.Set("adopted", len(snapshot.Adopt))
	detail.Set("settled", len(snapshot.Settle))
	detail.Set("retired", len(snapshot.Retire))
	detail.Set("returnsAdopted", len(snapshot.Returns.Adopt))
	detail.Set("returnsSettled", len(snapshot.Returns.Settle))
	encoded, err := jsjson.Marshal(detail)
	if err != nil {
		return err
	}
	if err := purgeAudit(w, "reconciled", nil, nil, w.Profile.ID, w.Profile.AccountID, string(encoded)); err != nil {
		return err
	}
	for _, op := range operations {
		if err := settlePurgeOperation(w, op, w.Profile.ID, w.Profile.AccountID); err != nil {
			return err
		}
	}
	return nil
}

func adoptPurgeOperation(w *api.Writing, id string, adopt purgeAdoption) error {
	op, at := adopt.Operation, w.Now()
	var from any
	if adopt.From != nil {
		parent, err := purgeOperationRow(w, *adopt.From)
		if err != nil {
			return err
		}
		if parent != nil {
			from = *adopt.From
		}
	}
	if _, err := w.Exec("INSERT INTO recording_purge_operations VALUES (?,'adopted',?,?,?,?,?,?)",
		op, id, from, w.Profile.ID, w.Profile.AccountID, "Recorded from the archive ("+adopt.Action+").", at); err != nil {
		return err
	}
	if _, err := w.Exec("INSERT INTO recording_purge_progress VALUES (?,'interrupted',?)", op, at); err != nil {
		return err
	}
	affected := len(adopt.Items) == 0
	for i, item := range adopt.Items {
		affected = affected || item.Observed != "retained"
		identity, err := jsjson.Marshal(item.Identity)
		if err != nil {
			return err
		}
		size, err := strconv.ParseInt(item.Identity.Size, 10, 64)
		if err != nil {
			return api.Fail(503, "Recording removal journal is unreadable; it was preserved.")
		}
		if _, err := w.Exec("INSERT INTO recording_purge_assets VALUES (?,?,?,?,?,?,?,?,?)", op, i, item.Hash, item.Owner, item.Item, string(identity), size, item.Observed, at); err != nil {
			return err
		}
	}
	for i, recording := range adopt.Recordings {
		exists, err := cleanupExists(w, "SELECT 1 FROM dvr_recordings WHERE id=?", recording)
		if err != nil {
			return err
		}
		prior := lifecycleMedia{State: "available"}
		var revision any
		if exists {
			prior, err = purgeAvailability(w, recording)
			if err != nil {
				return err
			}
			if affected && prior.State != "purged" {
				revision = prior.Revision + 1
				if _, err := w.Exec(`INSERT INTO dvr_recording_media(recording_id,state,operation_id,revision,updated_at) VALUES (?,'purged',?,?,?)
					ON CONFLICT(recording_id) DO UPDATE SET state='purged',operation_id=excluded.operation_id,revision=excluded.revision,updated_at=excluded.updated_at
					WHERE dvr_recording_media.revision=?`, recording, op, revision, at, prior.Revision); err != nil {
					return err
				}
			}
		}
		if _, err := w.Exec("INSERT INTO recording_purge_operation_items VALUES (?,?,?,?,?,?,?)", op, i, recording, prior.State, prior.Operation, prior.Revision, revision); err != nil {
			return err
		}
		if err := purgeAudit(w, "adopted", op, recording, w.Profile.ID, w.Profile.AccountID, nil); err != nil {
			return err
		}
	}
	return nil
}
