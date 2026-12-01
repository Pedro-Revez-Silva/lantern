package routes

import (
	"context"
	"errors"
	"slices"
	"time"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
	"lantern/internal/recordingcleanup"
)

const orphanOwnerLost = "Orphan media protection changed or expired. Review again."

type orphanPurgeRun struct {
	archive  *recordingcleanup.Archive
	review   string
	digest   string
	snapshot orphanPurgeSnapshot
	plan     recordingcleanup.OrphanOwnerPlan
	owner    *api.Claim
	witness  orphanClaimWitness
	done     map[string]bool
}

func (c *recordingCleanup) confirmOrphanPurge(r *api.Request, id, digest string) (api.Response, error) {
	if err := c.settleOrphanPurgePolicy(r); err != nil {
		return api.Response{}, err
	}
	var row media.Row
	if err := r.Read(func(s *api.Scope) error {
		var err error
		row, err = loadOrphanPurgeReview(s, "purge", id, digest)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	if row["confirmed_at"].JS() != nil {
		return c.orphanPurgeReceipt(r, scanText(row, "operation_id"), nil, true, true)
	}
	serial := scanText(row, "snapshot")
	var snapshot orphanPurgeSnapshot
	if err := readPurgeReviewSnapshot(serial, &snapshot); err != nil {
		return api.Response{}, err
	}
	if snapshot.Kind != "purge" || !fileeffects.ValidID(snapshot.Stage) || row["stage_operation_id"].JS() != snapshot.Stage ||
		len(snapshot.Items) < 1 || len(snapshot.Items) > 8 || snapshot.Policy.WindowDays < 1 || snapshot.Policy.WindowDays > 365 {
		return api.Response{}, api.Fail(503, "This review is unavailable.")
	}
	archive, err := orphanPurgeLayout(r, c)
	if err != nil {
		return c.orphanPurgeConfirmationRace(r, id, digest, err)
	}
	run := &orphanPurgeRun{archive: archive, review: id, digest: digest, snapshot: snapshot, done: map[string]bool{}}
	handoff := false
	defer func() {
		if !handoff {
			c.closeOrphanRemoval(r.Kernel(), run)
		}
	}()
	binding, err := archive.OrphanBinding()
	if err != nil {
		return api.Response{}, orphanArchiveError(err)
	}
	run.plan = recordingcleanup.OrphanOwnerPlan{Archive: binding.Archive, Operation: newID(), Action: "purge", From: &snapshot.Stage}
	c.setPurgeRun(run.plan.Operation, true)
	staged, err := orphanPurgeSource(archive, snapshot.Stage)
	if err != nil {
		return api.Response{}, err
	}
	scopes := make([]api.ClaimResource, 0, len(snapshot.Items))
	for _, evidence := range snapshot.Items {
		item := evidence.Item
		if !item.Valid() || item.Owner != snapshot.Stage || staged[item.Hash] != item {
			return api.Response{}, api.Fail(409, orphanPurgeChanged)
		}
		current, failure, err := assessOrphanPurgeItem(archive, item.Hash, item, true, evidence.StagedAt)
		if err != nil {
			return api.Response{}, err
		}
		if failure != "" || current.Clock != evidence.Clock || current.Bytes != evidence.Bytes {
			return api.Response{}, api.Fail(409, orphanPurgeChanged)
		}
		resource := api.AssetScope(item.Hash)
		resource.Device, resource.Inode = item.Identity.Device, item.Identity.Inode
		scopes = append(scopes, resource)
		run.plan.Items = append(run.plan.Items, item)
	}
	reviewFence := func(s *api.Scope, own bool) error {
		review, err := loadOrphanPurgeReview(s, "purge", id, digest)
		if err != nil {
			return err
		}
		if review["confirmed_at"].JS() != nil {
			return purgeReplay{scanText(review, "operation_id")}
		}
		if api.Number(review["expires_at"].JS()) <= float64(s.Now()) {
			return api.Fail(409, "This review expired. Review again.")
		}
		if review["snapshot"].JS() != serial {
			return api.Fail(409, "This review changed. Review the current state again.")
		}
		facts, err := c.requireOrphanPurgePolicy(s)
		if err != nil {
			return err
		}
		if facts != snapshot.Policy {
			return api.Fail(409, "Removal settings or their dependencies changed after this review. Review again.")
		}
		var holder *recordingcleanup.OrphanMetadataOwner
		if own {
			if err := checkOrphanRunOwner(s, run.archive, run.owner, run.witness); err != nil {
				return err
			}
			holder = liveOrphanMetadataOwner(s, run.witness)
		}
		current, err := archive.OrphanBinding()
		if err != nil || current != binding {
			return api.Fail(409, orphanOwnerLost)
		}
		return orphanPurgeFence(s, archive, snapshot, holder, run.plan.Operation, nil)
	}
	run.owner, err = r.AcquireRecordedClaim(r.Context(), "lifecycle", scopes, func(s *api.Scope) error {
		return reviewFence(s, false)
	}, func(w *api.Writing, ref api.ClaimReference) error {
		var err error
		run.witness, err = writeOrphanOwner(w, ref, run.plan, binding)
		return err
	})
	if err != nil {
		return c.orphanPurgeConfirmationRace(r, id, digest, err)
	}
	err = r.Write(func(w *api.Writing) error {
		if err := reviewFence(&w.Scope, true); err != nil {
			return err
		}
		return reserveOrphanPurge(w, run, row)
	})
	if err != nil {
		return c.orphanPurgeConfirmationRace(r, id, digest, err)
	}
	done := make(chan struct{})
	if !r.Kernel().Go(func(ctx context.Context) {
		defer close(done)
		defer c.closeOrphanRemoval(r.Kernel(), run)
		request := *r
		request.HTTP = r.HTTP.Clone(ctx)
		c.runOrphanPurge(&request, run)
	}) {
		return c.orphanPurgeReceipt(r, run.plan.Operation, nil, false, true)
	}
	handoff = true
	timer := time.NewTimer(3 * time.Second)
	defer timer.Stop()
	select {
	case <-done:
	case <-timer.C:
	case <-r.Context().Done():
		return api.Response{}, r.Context().Err()
	}
	return c.orphanPurgeReceipt(r, run.plan.Operation, nil, false, true)
}

func (c *recordingCleanup) orphanPurgeConfirmationRace(r *api.Request, id, digest string, failure error) (api.Response, error) {
	var replay purgeReplay
	if errors.As(failure, &replay) {
		return c.orphanPurgeReceipt(r, replay.operation, nil, true, true)
	}
	var refused *api.Error
	if !errors.As(failure, &refused) || refused.Status != 409 {
		return api.Response{}, failure
	}
	var op string
	_ = r.Read(func(s *api.Scope) error {
		row, err := loadOrphanPurgeReview(s, "purge", id, digest)
		if err == nil && row["confirmed_at"].JS() != nil {
			op = scanText(row, "operation_id")
		}
		return err
	})
	if op != "" {
		return c.orphanPurgeReceipt(r, op, nil, true, true)
	}
	return api.Response{}, failure
}

func writeOrphanOwner(w *api.Writing, ref api.ClaimReference, plan recordingcleanup.OrphanOwnerPlan, binding recordingcleanup.OrphanArchiveBinding) (orphanClaimWitness, error) {
	claim := recordingcleanup.ClaimIdentity{ID: ref.ID, Owner: ref.Owner}
	out := orphanClaimWitness{claim: claim, plan: plan, binding: binding}
	if !plan.Valid(claim) {
		return out, api.Fail(409, orphanOwnerLost)
	}
	row, err := firstRow(w, "SELECT created_at FROM media_claims WHERE id=?", ref.ID)
	if err != nil {
		return out, err
	}
	var encoded []string
	for _, value := range []any{binding, plan, orphanClaimResources(plan.Items)} {
		data, err := jsjson.Marshal(value)
		if err != nil {
			return out, err
		}
		encoded = append(encoded, string(data))
	}
	if _, err := w.Exec("INSERT INTO recording_orphan_claims VALUES (?,?,?,?,?,?,?,?)", ref.ID, ref.Owner, binding.Archive,
		plan.Operation, encoded[0], encoded[1], encoded[2], row["created_at"].JS()); err != nil {
		return out, err
	}
	out.row, err = firstRow(w, "SELECT * FROM recording_orphan_claims WHERE claim_id=?", ref.ID)
	if err != nil {
		return out, err
	}
	valid, err := out.matchesLease(w, w.Now(), true)
	if err == nil && !valid {
		err = api.Fail(409, orphanOwnerLost)
	}
	return out, err
}

func checkOrphanRunOwner(s *api.Scope, archive *recordingcleanup.Archive, claim *api.Claim, witness orphanClaimWitness) error {
	if err := claim.Check(s); err != nil {
		return err
	}
	if err := archive.Check(); err != nil {
		return orphanArchiveError(err)
	}
	id, err := orphanArchiveID(s, witness.binding.Root)
	if err != nil || id != witness.binding.Archive {
		return api.Fail(409, orphanOwnerLost)
	}
	valid, err := witness.matchesLease(s, s.Now(), true)
	if err == nil && !valid {
		err = api.Fail(409, orphanOwnerLost)
	}
	return err
}

func liveOrphanMetadataOwner(s *api.Scope, witness orphanClaimWitness) *recordingcleanup.OrphanMetadataOwner {
	return &recordingcleanup.OrphanMetadataOwner{ID: witness.claim.ID, Owner: witness.claim.Owner, Valid: func(q recordingcleanup.Queries) bool {
		if q != s {
			return false
		}
		valid, err := witness.matchesLease(s, s.Now(), true)
		return err == nil && valid
	}}
}

func releaseExactOrphanOwner(k *api.Kernel, claim *api.Claim, witness orphanClaimWitness, archive *recordingcleanup.Archive) {
	claim.Abandon()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = k.BackgroundWrite(ctx, func(b *api.Background) error {
		if err := archive.Check(); err != nil {
			return err
		}
		row, err := firstRow(b, "SELECT value FROM settings WHERE key='recording_storage_id'")
		if err != nil || scanText(row, "value") != witness.binding.Archive {
			return err
		}
		valid, err := witness.matchesLease(b, b.Now(), true)
		if err != nil {
			return err
		}
		if !valid {
			valid, err = witness.matches(b, b.Now())
		}
		if err != nil || !valid {
			return err
		}
		_, err = b.Exec("DELETE FROM media_claims WHERE id=? AND owner=? AND kind='lifecycle'", witness.claim.ID, witness.claim.Owner)
		return err
	})
}

func (c *recordingCleanup) closeOrphanRemoval(k *api.Kernel, run *orphanPurgeRun) {
	if run.owner != nil {
		if run.owner.Lost() {
			run.owner.Abandon()
		} else {
			releaseExactOrphanOwner(k, run.owner, run.witness, run.archive)
		}
	}
	run.archive.Close()
	if run.plan.Operation != "" {
		c.setPurgeRun(run.plan.Operation, false)
	}
}

func orphanPurgeAudit(w purgeWriter, kind string, op, actor, account, detail any) error {
	_, err := w.Exec("INSERT INTO recording_orphan_purge_audit VALUES (?,?,?,?,?,?,?)", newID(), w.Now(), kind, op, actor, account, detail)
	return err
}

func insertOrphanPurgeItem(w purgeWriter, op string, ordinal int, item recordingcleanup.JournalItem, bytes int64, outcome string) error {
	encoded, err := jsjson.Marshal(item.Identity)
	if err != nil {
		return err
	}
	if _, err := w.Exec("INSERT INTO recording_orphan_purge_items VALUES (?,?,?,?,?,?,?)", op, ordinal, item.Hash, item.Owner, item.Item, string(encoded), bytes); err != nil {
		return err
	}
	_, err = w.Exec("INSERT INTO recording_orphan_purge_outcomes VALUES (?,?,?,?)", op, item.Hash, outcome, w.Now())
	return err
}

func reserveOrphanPurge(w *api.Writing, run *orphanPurgeRun, review media.Row) error {
	op, stage := run.plan.Operation, run.snapshot.Stage
	if _, err := w.Exec("INSERT INTO recording_orphan_purge_operations VALUES (?,?,0,?,?,?,?,?)", op, stage, run.review,
		w.Profile.ID, w.Profile.AccountID, review["note"].JS(), w.Now()); err != nil {
		return err
	}
	if _, err := w.Exec("INSERT INTO recording_orphan_purge_progress VALUES (?,'running',1,?)", op, w.Now()); err != nil {
		return err
	}
	for i, evidence := range run.snapshot.Items {
		if err := insertOrphanPurgeItem(w, op, i, evidence.Item, evidence.Bytes, "pending"); err != nil {
			return err
		}
	}
	if _, err := w.Exec("UPDATE recording_orphan_purge_reviews SET confirmed_at=?,operation_id=? WHERE id=? AND confirmed_at IS NULL", w.Now(), op, run.review); err != nil {
		return err
	}
	return orphanPurgeAudit(w, "purge-started", op, w.Profile.ID, w.Profile.AccountID, nil)
}

func orphanPurgeTombstone(w purgeWriter, stage, hash, outcome string) error {
	if outcome == "retained" {
		return nil
	}
	location := "unknown"
	if outcome == "removed" {
		location = "missing"
	}
	_, err := w.Exec("UPDATE recording_orphan_outcomes SET location=?,updated_at=? WHERE operation_id=? AND hash=?", location, w.Now(), stage, hash)
	return err
}

func projectOrphanPurgeItem(r *api.Request, run *orphanPurgeRun, hash, outcome string) error {
	err := r.Kernel().BackgroundWrite(r.Context(), func(b *api.Background) error {
		result, err := b.Exec("UPDATE recording_orphan_purge_outcomes SET outcome=?,updated_at=? WHERE operation_id=? AND hash=? AND outcome='pending'",
			outcome, b.Now(), run.plan.Operation, hash)
		if err != nil {
			return err
		}
		if n, err := result.RowsAffected(); err != nil || n != 1 {
			if err != nil {
				return err
			}
			return api.Fail(503, "A removal outcome was already recorded.")
		}
		return orphanPurgeTombstone(b, run.snapshot.Stage, hash, outcome)
	})
	if err == nil && outcome == "removed" {
		run.done[hash] = true
	}
	return err
}

func orphanPurgeOverall(rows []media.Row) string {
	var removed int
	for _, row := range rows {
		switch scanText(row, "outcome") {
		case "pending", "unknown", "":
			return "unknown"
		case "removed":
			removed++
		}
	}
	switch {
	case removed == len(rows):
		return "complete"
	case removed == 0:
		return "not-removed"
	default:
		return "partial"
	}
}

func (c *recordingCleanup) runOrphanPurge(r *api.Request, run *orphanPurgeRun) {
	err := c.applyOrphanPurge(r, run)
	if err == nil {
		err = r.Kernel().BackgroundWrite(r.Context(), func(b *api.Background) error {
			rows, err := orphanPurgeItemRows(b, run.plan.Operation)
			if err != nil {
				return err
			}
			if slices.ContainsFunc(rows, func(row media.Row) bool { return scanText(row, "outcome") == "pending" }) {
				return api.Fail(503, "Unsettled removal outcome.")
			}
			_, err = b.Exec("UPDATE recording_orphan_purge_progress SET state=?,verified=1,updated_at=? WHERE operation_id=? AND state='running'",
				orphanPurgeOverall(rows), b.Now(), run.plan.Operation)
			return err
		})
	}
	if err != nil {
		_ = r.Kernel().BackgroundWrite(r.Context(), func(b *api.Background) error {
			_, err := b.Exec("UPDATE recording_orphan_purge_progress SET state='interrupted',updated_at=? WHERE operation_id=? AND state='running'", b.Now(), run.plan.Operation)
			return err
		})
	}
	_ = c.pauseOrphanPurgePolicy(r.Context(), r.Kernel())
}

func (c *recordingCleanup) applyOrphanPurge(r *api.Request, run *orphanPurgeRun) (result error) {
	guard := func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return errPurgeStopped
		}
		if err := checkOrphanRunOwner(s, run.archive, run.owner, run.witness); err != nil {
			return errPurgeStopped
		}
		review, err := loadOrphanPurgeReview(s, "purge", run.review, run.digest)
		if err != nil || api.Number(review["expires_at"].JS()) <= float64(s.Now()) || review["operation_id"].JS() != run.plan.Operation {
			return errPurgeStopped
		}
		facts, err := c.requireOrphanPurgePolicy(s)
		if err != nil || facts != run.snapshot.Policy {
			return errPurgeStopped
		}
		if err := orphanPurgeFence(s, run.archive, run.snapshot, liveOrphanMetadataOwner(s, run.witness), run.plan.Operation, run.done); err != nil {
			return errPurgeStopped
		}
		return nil
	}
	stopBeforeJournal := func() error {
		for _, item := range run.plan.Items {
			if err := projectOrphanPurgeItem(r, run, item.Hash, "retained"); err != nil {
				return err
			}
		}
		return nil
	}
	if err := r.Read(guard); err != nil {
		return stopBeforeJournal()
	}
	source, err := orphanPurgeSource(run.archive, run.snapshot.Stage)
	if err != nil {
		return stopBeforeJournal()
	}
	for _, item := range run.plan.Items {
		if source[item.Hash] != item || !returnSlotMatches(run.archive, item) {
			return stopBeforeJournal()
		}
	}
	if err := r.Read(guard); err != nil {
		return stopBeforeJournal()
	}
	begin := &recordingcleanup.OrphanPurgeBegin{Kind: "begin", Action: "purge", From: run.snapshot.Stage, Claim: run.witness.claim, Items: run.plan.Items}
	journal, err := run.archive.CreateJournal(run.plan.Operation, recordingcleanup.OrphanPurgeFormat, begin, r.Now())
	if err != nil {
		return err
	}
	defer func() {
		if err := journal.Close(); err != nil {
			result = err
		}
	}()
	options := recordingcleanup.EffectOptions{Runner: c.purgeRunner, Helper: c.purgeHelper, Authorize: func(ctx context.Context) error {
		request := *r
		request.HTTP = r.HTTP.Clone(ctx)
		return request.Read(guard)
	}}
	observations := make([]recordingcleanup.Observation, 0, len(run.plan.Items))
	stopped := false
	for _, item := range run.plan.Items {
		outcome := "retained"
		if !stopped {
			if err := r.Read(guard); err != nil {
				outcome = run.archive.ObserveOrphanPurge(item, false)
			} else {
				if err := journal.Append(&recordingcleanup.OrphanIntent{Kind: "intent", Hash: item.Hash}, r.Now()); err != nil {
					return err
				}
				report, err := run.archive.PurgeSlot(r.Context(), item, run.plan.Operation, options)
				switch {
				case errors.Is(err, mediaproc.ErrEffectNotStarted) || report.Outcome == "refused":
					outcome = run.archive.ObserveOrphanPurge(item, false)
				case err != nil || report.Outcome != "purged":
					outcome = "unknown"
				default:
					outcome = run.archive.ObserveOrphanPurge(item, true)
					if outcome == "removed" {
						if err := journal.Append(&recordingcleanup.OrphanReceipt{Kind: "receipt", Hash: item.Hash, Result: "removed"}, r.Now()); err != nil {
							return err
						}
					}
				}
			}
			stopped = outcome != "removed"
		}
		if err := projectOrphanPurgeItem(r, run, item.Hash, outcome); err != nil {
			return err
		}
		observations = append(observations, recordingcleanup.Observation{Hash: item.Hash, State: outcome})
	}
	return journal.Append(&recordingcleanup.OrphanOutcome{Kind: "outcome", Items: observations}, r.Now())
}
