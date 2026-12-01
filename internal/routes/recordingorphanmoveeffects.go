package routes

import (
	"context"
	"errors"
	"net/http"
	"os"
	"slices"
	"time"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
	"lantern/internal/recordingcleanup"
)

type orphanMoveRun struct {
	archive *recordingcleanup.Archive
	review  string
	digest  string
	plan    recordingcleanup.OrphanOwnerPlan
	stage   orphanStageSnapshot
	recover orphanRecoverSnapshot
	owner   *api.Claim
	witness orphanClaimWitness
	moved   map[string]bool
}

type orphanMoveReceipt struct {
	Operation  *orphanOperationView `json:"operation"`
	Reconciled *int                 `json:"reconciled"`
	Replayed   bool                 `json:"replayed"`
}

func (c *recordingCleanup) orphanMoveReceipt(r *api.Request, op string, replay bool) (api.Response, error) {
	out := orphanMoveReceipt{Replayed: replay}
	err := r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		row, err := firstRow(s, "SELECT * FROM recording_orphan_operations WHERE id=?", op)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(503, "This receipt is unavailable.")
		}
		reconcile, err := c.orphanReconcileStatus(s)
		if err != nil {
			return err
		}
		reasons, err := c.orphanArchiveReasons(s, reconcile)
		if err != nil {
			return err
		}
		view, err := c.orphanOperationView(s, row, len(reasons) == 0)
		out.Operation = &view
		return err
	})
	return purgeResponse(200, out, err)
}

func loadOrphanMoveReview(s *api.Scope, action, id, digest string) (media.Row, error) {
	if err := recordingAdmin(s); err != nil {
		return nil, err
	}
	if _, err := orphanPolicyRow(s); err != nil {
		return nil, err
	}
	row, err := orphanOptionalRow(s, "recording_orphan_reviews", `SELECT * FROM recording_orphan_reviews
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

func (c *recordingCleanup) confirmOrphanStage(r *api.Request) (api.Response, error) {
	return c.confirmOrphanMove(r, "stage")
}

func (c *recordingCleanup) confirmOrphanRecover(r *api.Request) (api.Response, error) {
	return c.confirmOrphanMove(r, "recover")
}

func (c *recordingCleanup) confirmOrphanMove(r *api.Request, action string) (api.Response, error) {
	id := r.Param("review")
	if !fileeffects.ValidID(id) {
		return api.Response{}, api.Fail(http.StatusNotFound, "Unknown orphan media endpoint.")
	}
	input, err := r.ReadStrictJSON(recordingCleanupFields)
	if err != nil {
		return api.Response{}, err
	}
	if err := r.Read(recordingAdmin); err != nil {
		return api.Response{}, err
	}
	digest, err := cleanupConfirmDigest(input)
	if err != nil {
		return api.Response{}, api.Fail(400, "Check the orphan media fields.")
	}
	if err := c.settleOrphanPolicy(r); err != nil {
		return api.Response{}, err
	}
	var row media.Row
	if err := r.Read(func(s *api.Scope) error {
		var err error
		row, err = loadOrphanMoveReview(s, action, id, digest)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	if row["confirmed_at"].JS() != nil {
		return c.orphanMoveReceipt(r, scanText(row, "operation_id"), true)
	}
	serial := scanText(row, "snapshot")
	archive, archiveID, err := c.lockOrphanArchive(r)
	if err != nil {
		return c.orphanMoveConfirmationRace(r, action, id, digest, err)
	}
	run := &orphanMoveRun{archive: archive, review: id, digest: digest, moved: map[string]bool{},
		plan: recordingcleanup.OrphanOwnerPlan{Archive: archiveID, Action: action, Operation: newID()}}
	handoff := false
	defer func() {
		if !handoff {
			c.closeOrphanMove(r.Kernel(), run)
		}
	}()
	binding, err := archive.OrphanBinding()
	if err != nil {
		return api.Response{}, orphanArchiveError(err)
	}
	if err := run.loadPlan(row, serial); err != nil {
		return api.Response{}, err
	}
	c.setPurgeRun(run.plan.Operation, true)
	scopes := make([]api.ClaimResource, 0, len(run.plan.Items))
	for _, item := range run.plan.Items {
		resource := api.AssetScope(item.Hash)
		resource.Device, resource.Inode = item.Identity.Device, item.Identity.Inode
		scopes = append(scopes, resource)
	}
	fence := func(s *api.Scope, owned bool) error {
		review, err := loadOrphanMoveReview(s, action, id, digest)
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
		policy, err := c.orphanMovePolicy(s, action)
		if err != nil {
			return err
		}
		current, err := archive.OrphanBinding()
		if err != nil || current != binding {
			return api.Fail(409, orphanOwnerLost)
		}
		var holder *recordingcleanup.OrphanMetadataOwner
		if owned {
			if err := checkOrphanRunOwner(s, archive, run.owner, run.witness); err != nil {
				return err
			}
			holder = liveOrphanMetadataOwner(s, run.witness)
		}
		if action == "stage" {
			if policy != run.stage.Policy {
				return api.Fail(409, "Orphan staging settings changed after this review. Review again.")
			}
			return stageEvidenceFence(s, archive, run.stage.Items, holder, run.plan.Operation, nil)
		}
		if policy.Storage != run.recover.Storage {
			return api.Fail(409, "The recording archive changed after this review. Review again.")
		}
		return recoverEvidenceFence(s, archive, run.recover)
	}
	run.owner, err = r.AcquireRecordedClaim(r.Context(), "lifecycle", scopes, func(s *api.Scope) error {
		return fence(s, false)
	}, func(w *api.Writing, ref api.ClaimReference) error {
		var err error
		run.witness, err = writeOrphanOwner(w, ref, run.plan, binding)
		return err
	})
	if err != nil {
		return c.orphanMoveConfirmationRace(r, action, id, digest, err)
	}
	err = r.Write(func(w *api.Writing) error {
		if err := fence(&w.Scope, true); err != nil {
			return err
		}
		return reserveOrphanMove(w, run, row)
	})
	if err != nil {
		return c.orphanMoveConfirmationRace(r, action, id, digest, err)
	}
	done := make(chan struct{})
	if !r.Kernel().Go(func(ctx context.Context) {
		defer close(done)
		defer c.closeOrphanMove(r.Kernel(), run)
		request := *r
		request.HTTP = r.HTTP.Clone(ctx)
		c.runOrphanMove(&request, run)
	}) {
		return c.orphanMoveReceipt(r, run.plan.Operation, false)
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
	return c.orphanMoveReceipt(r, run.plan.Operation, false)
}

func (run *orphanMoveRun) loadPlan(row media.Row, serial string) error {
	unavailable := api.Fail(503, "This review is unavailable.")
	if run.plan.Action == "stage" {
		if err := readPurgeReviewSnapshot(serial, &run.stage); err != nil {
			return err
		}
		if run.stage.Kind != "stage" || len(run.stage.Items) == 0 || len(run.stage.Items) > 8 || row["from_operation_id"].JS() != nil {
			return unavailable
		}
		for _, evidence := range run.stage.Items {
			item := recordingcleanup.JournalItem{Hash: evidence.Hash, Owner: run.plan.Operation, Item: newID(), Identity: evidence.Identity}
			if !item.Valid() {
				return unavailable
			}
			checked, err := run.archive.InspectAsset(item.Hash, &item.Identity)
			if err != nil || checked.State != "ok" {
				return api.Fail(409, orphanMoveChanged)
			}
			run.plan.Items = append(run.plan.Items, item)
		}
		return nil
	}
	if err := readPurgeReviewSnapshot(serial, &run.recover); err != nil {
		return err
	}
	if run.recover.Kind != "recover" || !fileeffects.ValidID(run.recover.From) || row["from_operation_id"].JS() != run.recover.From ||
		len(run.recover.Items) == 0 || len(run.recover.Items) > 8 {
		return unavailable
	}
	run.plan.From = &run.recover.From
	source, err := orphanRecoverySource(run.archive, run.recover.From)
	if err != nil {
		return err
	}
	for _, evidence := range run.recover.Items {
		item := evidence.Item
		if !item.Valid() || item.Owner != run.recover.From || source[item.Hash] != item || !returnSlotMatches(run.archive, item) {
			return api.Fail(409, orphanMoveChanged)
		}
		run.plan.Items = append(run.plan.Items, item)
	}
	return nil
}

func (c *recordingCleanup) orphanMoveConfirmationRace(r *api.Request, action, id, digest string, failure error) (api.Response, error) {
	var replay purgeReplay
	if errors.As(failure, &replay) {
		return c.orphanMoveReceipt(r, replay.operation, true)
	}
	var refused *api.Error
	if !errors.As(failure, &refused) || refused.Status != 409 {
		return api.Response{}, failure
	}
	var op string
	_ = r.Read(func(s *api.Scope) error {
		row, err := loadOrphanMoveReview(s, action, id, digest)
		if err == nil && row["confirmed_at"].JS() != nil {
			op = scanText(row, "operation_id")
		}
		return err
	})
	if op != "" {
		return c.orphanMoveReceipt(r, op, true)
	}
	return api.Response{}, failure
}

func (c *recordingCleanup) closeOrphanMove(k *api.Kernel, run *orphanMoveRun) {
	if run.owner != nil {
		if run.owner.Lost() {
			run.owner.Abandon()
		} else {
			releaseExactOrphanOwner(k, run.owner, run.witness, run.archive)
		}
	}
	run.archive.Close()
	c.setPurgeRun(run.plan.Operation, false)
}

func reserveOrphanMove(w *api.Writing, run *orphanMoveRun, row media.Row) error {
	op, action := run.plan.Operation, run.plan.Action
	if _, err := w.Exec("INSERT INTO recording_orphan_operations VALUES (?,?,0,?,?,?,?,?,?)", op, action, run.review,
		run.plan.From, w.Profile.ID, w.Profile.AccountID, row["note"].JS(), w.Now()); err != nil {
		return err
	}
	if _, err := w.Exec("INSERT INTO recording_orphan_progress VALUES (?,'running',1,?)", op, w.Now()); err != nil {
		return err
	}
	for i, item := range run.plan.Items {
		identity, err := jsjson.Marshal(item.Identity)
		if err != nil {
			return err
		}
		var bytes int64
		location := "published"
		if action == "stage" {
			bytes = run.stage.Items[i].Bytes
		} else {
			bytes = run.recover.Items[i].Bytes
			location = "private"
		}
		if _, err := w.Exec("INSERT INTO recording_orphan_operation_items VALUES (?,?,?,?,?,?,?)", op, i, item.Hash, item.Owner, item.Item, string(identity), bytes); err != nil {
			return err
		}
		if _, err := w.Exec("INSERT INTO recording_orphan_outcomes VALUES (?,?,'pending',?,?)", op, item.Hash, location, w.Now()); err != nil {
			return err
		}
	}
	if _, err := w.Exec("UPDATE recording_orphan_reviews SET confirmed_at=?,operation_id=? WHERE id=? AND confirmed_at IS NULL", w.Now(), op, run.review); err != nil {
		return err
	}
	return orphanAudit(w, action+"-started", op, nil)
}

func (c *recordingCleanup) runOrphanMove(r *api.Request, run *orphanMoveRun) {
	results, err := c.applyOrphanMove(r, run)
	action, op := run.plan.Action, run.plan.Operation
	if err != nil {
		results = nil
	}
	observed, err := run.archive.RecoverOrphanMoves(op, action, run.plan.From, run.plan.Items)
	if err == nil {
		for i := range observed {
			if state, ok := results[observed[i].Hash]; ok {
				observed[i].Outcome = state
			}
			if action == "stage" && observed[i].Outcome == "not-moved" && observed[i].Location != "published" {
				observed[i].Outcome = "unknown"
				if observed[i].Location == "missing" {
					observed[i].Outcome = "missing"
				}
			}
		}
		_ = r.Kernel().BackgroundWrite(r.Context(), func(b *api.Background) error {
			return projectOrphanMove(b, run.plan, observed)
		})
	}
	_ = c.pauseOrphanPolicy(r.Context(), r.Kernel())
}

func projectOrphanMove(w purgeWriter, plan recordingcleanup.OrphanOwnerPlan, observed []recordingcleanup.OrphanObservation) error {
	for _, row := range observed {
		if _, err := w.Exec("UPDATE recording_orphan_outcomes SET outcome=?,location=?,updated_at=? WHERE operation_id=? AND hash=?",
			row.Outcome, row.Location, w.Now(), plan.Operation, row.Hash); err != nil {
			return err
		}
		if plan.Action == "recover" && plan.From != nil {
			if _, err := w.Exec("UPDATE recording_orphan_outcomes SET location=?,updated_at=? WHERE operation_id=? AND hash=?",
				row.Location, w.Now(), *plan.From, row.Hash); err != nil {
				return err
			}
		}
	}
	_, err := w.Exec("UPDATE recording_orphan_progress SET state=?,verified=1,updated_at=? WHERE operation_id=?",
		orphanMoveState(observed), w.Now(), plan.Operation)
	return err
}

func (c *recordingCleanup) applyOrphanMove(r *api.Request, run *orphanMoveRun) (results map[string]string, result error) {
	action := run.plan.Action
	guard := func(s *api.Scope) error {
		if err := checkOrphanRunOwner(s, run.archive, run.owner, run.witness); err != nil {
			return errPurgeStopped
		}
		review, err := loadOrphanMoveReview(s, action, run.review, run.digest)
		if err != nil || api.Number(review["expires_at"].JS()) <= float64(s.Now()) || review["operation_id"].JS() != run.plan.Operation {
			return errPurgeStopped
		}
		policy, err := c.orphanMovePolicy(s, action)
		if err != nil {
			return errPurgeStopped
		}
		if action == "stage" {
			if policy != run.stage.Policy || stageEvidenceFence(s, run.archive, run.stage.Items,
				liveOrphanMetadataOwner(s, run.witness), run.plan.Operation, run.moved) != nil {
				return errPurgeStopped
			}
		} else if policy.Storage != run.recover.Storage {
			return errPurgeStopped
		}
		return nil
	}
	if err := r.Read(guard); err != nil {
		return nil, err
	}
	if action == "recover" {
		source, err := orphanRecoverySource(run.archive, run.recover.From)
		if err != nil {
			return nil, err
		}
		for _, item := range run.plan.Items {
			if source[item.Hash] != item || !returnSlotMatches(run.archive, item) {
				return nil, errPurgeStopped
			}
		}
	} else {
		for _, item := range run.plan.Items {
			if !returnPublishedMatches(run.archive, item.Hash, &item.Identity) {
				return nil, errPurgeStopped
			}
		}
	}
	if _, err := run.archive.OpenLayout(true); err != nil {
		return nil, err
	}
	if err := r.Read(guard); err != nil {
		return nil, err
	}
	begin := &recordingcleanup.OrphanBegin{Kind: "begin", Action: action, From: run.plan.From, Claim: run.witness.claim, Items: run.plan.Items}
	journal, err := run.archive.CreateJournal(run.plan.Operation, recordingcleanup.OrphanFormat, begin, r.Now())
	if err != nil {
		return nil, err
	}
	defer func() {
		if err := journal.Close(); err != nil {
			result = err
		}
	}()
	results = map[string]string{}
	stopped := false
	for _, item := range run.plan.Items {
		state := "not-moved"
		if !stopped {
			check := func(s *api.Scope) error {
				if err := guard(s); err != nil {
					return err
				}
				if action == "recover" && orphanRecoveryReferences(s, item, s.Now()) != "" {
					return errPurgeStopped
				}
				return nil
			}
			state, err = c.moveOneOrphan(r, run, journal, item, check)
			if err != nil {
				return nil, err
			}
			stopped = !slices.Contains([]string{"staged", "returned", "matching"}, state)
			run.moved[item.Hash] = state == "staged"
		}
		results[item.Hash] = state
	}
	locations := []recordingcleanup.Observation{}
	for _, item := range run.plan.Items {
		state := "unknown"
		switch run.archive.ObserveReturn(item) {
		case "returned":
			state = "published"
		case "staged":
			state = "staged"
		case "occupied":
			state = "conflict"
			if results[item.Hash] == "matching" {
				state = "matching"
			}
		}
		locations = append(locations, recordingcleanup.Observation{Hash: item.Hash, State: state})
	}
	return results, journal.Append(&recordingcleanup.OrphanOutcome{Kind: "outcome", Items: locations}, r.Now())
}

func (c *recordingCleanup) moveOneOrphan(r *api.Request, run *orphanMoveRun, journal *recordingcleanup.Journal, item recordingcleanup.JournalItem,
	check func(*api.Scope) error) (string, error) {
	if err := r.Read(check); err != nil {
		return "not-moved", nil
	}
	archive := run.archive
	action := run.plan.Action
	if action == "stage" {
		if err := archive.PrepareItem(item); err != nil {
			return "not-moved", nil
		}
	}
	if err := journal.Append(&recordingcleanup.OrphanIntent{Kind: "intent", Hash: item.Hash}, r.Now()); err != nil {
		return "", err
	}
	if err := r.Read(check); err != nil {
		return "not-moved", nil
	}
	receipt := func(state string) (string, error) {
		err := journal.Append(&recordingcleanup.OrphanReceipt{Kind: "receipt", Hash: item.Hash, Result: state}, r.Now())
		return state, err
	}
	if action == "recover" {
		published, err := archive.PublishedIdentity(item.Hash)
		if !errors.Is(err, os.ErrNotExist) {
			if err == nil && returnPublishedMatches(archive, item.Hash, published) && returnSlotMatches(archive, item) {
				return receipt("matching")
			}
			return "conflict", nil
		}
	}
	options := recordingcleanup.EffectOptions{Runner: c.purgeRunner, Helper: c.purgeHelper, Authorize: func(ctx context.Context) error {
		request := *r
		request.HTTP = r.HTTP.Clone(ctx)
		return request.Read(check)
	}}
	move := archive.Stage
	if action == "recover" {
		move = archive.Return
	}
	report, err := move(r.Context(), item, options)
	switch {
	case errors.Is(err, mediaproc.ErrEffectNotStarted) || report.Outcome == "refused":
		return "not-moved", nil
	case err != nil || report.Outcome != "moved":
		return "unknown", nil
	}
	observed := archive.ObserveReturn(item)
	if action == "stage" && observed == "staged" && returnSlotMatches(archive, item) {
		return receipt("staged")
	}
	if action == "recover" && observed == "returned" && returnPublishedMatches(archive, item.Hash, &item.Identity) {
		return receipt("returned")
	}
	return "unknown", nil
}
