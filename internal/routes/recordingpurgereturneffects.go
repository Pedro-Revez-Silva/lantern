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

type purgeReturnRun struct {
	id         string
	root       string
	chain      []string
	recordings []string
	plan       []returnPlanItem
	archive    *recordingcleanup.Archive
	claim      *api.Claim
}

func loadReturnReview(s *api.Scope, id, digest string) (media.Row, error) {
	if err := recordingAdmin(s); err != nil {
		return nil, err
	}
	if err := purgeReturnVersion(s); err != nil {
		return nil, err
	}
	row, err := orphanOptionalRow(s, "recording_purge_return_reviews", `SELECT * FROM recording_purge_return_reviews
		WHERE id=? AND profile_id=? AND account_id=?`, id, s.Profile.ID, s.Profile.AccountID)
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

func (c *recordingCleanup) confirmPurgeReturn(r *api.Request, id, digest string) (api.Response, error) {
	var review media.Row
	if err := r.Read(func(s *api.Scope) error {
		var err error
		review, err = loadReturnReview(s, id, digest)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	if review["confirmed_at"].JS() != nil {
		return c.purgeReturnReceipt(r, scanText(review, "return_id"), true, true)
	}
	root, serial := scanText(review, "operation_id"), scanText(review, "snapshot")
	if !fileeffects.ValidID(root) {
		return api.Response{}, api.Fail(503, "This review is unavailable.")
	}
	archive, err := c.openPurgeArchive(r)
	if err != nil {
		return c.returnConfirmationRace(r, id, digest, err)
	}
	run := &purgeReturnRun{id: newID(), root: root, archive: archive}
	c.setPurgeRun(run.id, true)
	handoff := false
	defer func() {
		if !handoff {
			if run.claim != nil {
				run.claim.Release()
			}
			archive.Close()
			c.setPurgeRun(run.id, false)
		}
	}()
	if err := c.assertPurgeJournalsKnown(r, archive); err != nil {
		return api.Response{}, err
	}
	var facts returnFacts
	var reviewed returnSnapshot
	guard := func(s *api.Scope, claims bool) error {
		current, err := loadReturnReview(s, id, digest)
		if err != nil {
			return err
		}
		if current["confirmed_at"].JS() != nil {
			return purgeReplay{scanText(current, "return_id")}
		}
		if api.Number(current["expires_at"].JS()) <= float64(s.Now()) {
			return api.Fail(409, "This review expired. Review again.")
		}
		if err := archive.Check(); err != nil {
			return orphanArchiveError(err)
		}
		if scanText(current, "snapshot") != serial {
			return api.Fail(409, "This review changed. Review the current state again.")
		}
		facts, err = c.returnChainFacts(s, root, claims)
		return returnHTTPError(err)
	}
	if err := r.Read(func(s *api.Scope) error {
		return guard(s, true)
	}); err != nil {
		return c.returnConfirmationRace(r, id, digest, err)
	}
	reviewed, err = c.makeReturnSnapshot(facts, archive, false)
	if err != nil {
		return c.returnConfirmationRace(r, id, digest, returnHTTPError(err))
	}
	same, err := exactPurgeReview(reviewed, serial)
	if err != nil {
		return api.Response{}, err
	}
	if !same {
		return api.Response{}, api.Fail(409, "The kept media or its place in the archive changed. Review again.")
	}
	fence := func(s *api.Scope, claims bool) error {
		if err := guard(s, claims); err != nil {
			return err
		}
		digest, err := cleanupDigest(facts)
		if err != nil {
			return err
		}
		if digest != reviewed.Facts {
			return api.Fail(409, "This removal, its recordings or their media changed. Review again.")
		}
		return nil
	}
	scopes := make([]api.ClaimResource, 0, len(facts.Recordings))
	for _, recording := range facts.Recordings {
		scopes = append(scopes, api.RecordingScope(recording.ID))
	}
	run.claim, err = r.AcquireRecordedClaimFor(r.Context(), "lifecycle", scopes, purgeLease,
		func(s *api.Scope) error { return fence(s, true) }, recordPurgeClaim(run.id))
	if err != nil {
		return c.returnConfirmationRace(r, id, digest, err)
	}
	err = r.Write(func(w *api.Writing) error {
		if err := run.claim.Check(&w.Scope); err != nil {
			return err
		}
		if err := fence(&w.Scope, false); err != nil {
			return err
		}
		for _, op := range facts.Chain {
			run.chain = append(run.chain, op[0])
		}
		for _, recording := range facts.Recordings {
			run.recordings = append(run.recordings, recording.ID)
		}
		run.plan = reviewed.Plan
		return reservePurgeReturn(w, run, facts, review)
	})
	if err != nil {
		return c.returnConfirmationRace(r, id, digest, err)
	}
	done := make(chan struct{})
	if !r.Kernel().Go(func(ctx context.Context) {
		defer close(done)
		defer c.setPurgeRun(run.id, false)
		defer archive.Close()
		defer run.claim.Release()
		request := *r
		request.HTTP = r.HTTP.Clone(ctx)
		c.runPurgeReturn(&request, run)
	}) {
		return c.purgeReturnReceipt(r, run.id, false, true)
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
	return c.purgeReturnReceipt(r, run.id, false, true)
}

func (c *recordingCleanup) returnConfirmationRace(r *api.Request, id, digest string, failure error) (api.Response, error) {
	var replay purgeReplay
	if errors.As(failure, &replay) {
		return c.purgeReturnReceipt(r, replay.operation, true, true)
	}
	var refused *api.Error
	if !errors.As(failure, &refused) || refused.Status != 409 {
		return api.Response{}, failure
	}
	var value string
	_ = r.Read(func(s *api.Scope) error {
		row, err := loadReturnReview(s, id, digest)
		if err == nil && row["confirmed_at"].JS() != nil {
			value = scanText(row, "return_id")
		}
		return err
	})
	if value != "" {
		return c.purgeReturnReceipt(r, value, true, true)
	}
	return api.Response{}, failure
}

func returnAudit(w purgeWriter, kind string, value, recording, actor, account, detail any) error {
	_, err := w.Exec("INSERT INTO recording_purge_return_audit VALUES (?,?,?,?,?,?,?,?)", newID(), w.Now(), kind, value, recording, actor, account, detail)
	return err
}

func reservePurgeReturn(w *api.Writing, run *purgeReturnRun, facts returnFacts, review media.Row) error {
	at := w.Now()
	chain, err := jsjson.Marshal(run.chain)
	if err != nil {
		return err
	}
	if _, err := w.Exec("INSERT INTO recording_purge_returns VALUES (?,'return',?,?,?,?,?,?,?)", run.id, review["id"].JS(), run.root, string(chain),
		w.Profile.ID, w.Profile.AccountID, review["note"].JS(), at); err != nil {
		return err
	}
	if _, err := w.Exec("INSERT INTO recording_purge_return_progress VALUES (?,'running',?)", run.id, at); err != nil {
		return err
	}
	for i, recording := range facts.Recordings {
		if _, err := w.Exec("INSERT INTO recording_purge_return_recordings VALUES (?,?,?,?,?,?)", run.id, i, recording.ID, recording.Revision,
			recording.Prior.State, recording.Prior.Operation); err != nil {
			return err
		}
		if err := returnAudit(w, "return-started", run.id, recording.ID, w.Profile.ID, w.Profile.AccountID, nil); err != nil {
			return err
		}
	}
	for i, plan := range run.plan {
		outcome := "pending"
		if plan.Action == "in-place" {
			outcome = "in-place"
		}
		if err := insertReturnItem(w, run.id, i, plan.ReturnItem, plan.Bytes, outcome); err != nil {
			return err
		}
	}
	_, err = w.Exec("UPDATE recording_purge_return_reviews SET confirmed_at=?,return_id=? WHERE id=? AND confirmed_at IS NULL", at, run.id, review["id"].JS())
	return err
}

func insertReturnItem(w purgeWriter, id string, ordinal int, item recordingcleanup.ReturnItem, bytes int64, outcome string) error {
	identity, err := jsjson.Marshal(item.Identity)
	if err != nil {
		return err
	}
	_, err = w.Exec("INSERT INTO recording_purge_return_items VALUES (?,?,?,?,?,?,?,?,?,?)", id, ordinal, item.Hash, item.Owner, item.Item,
		string(identity), item.Action, bytes, outcome, w.Now())
	return err
}

func (c *recordingCleanup) runPurgeReturn(r *api.Request, run *purgeReturnRun) {
	err := c.applyPurgeReturn(r, run)
	if err == nil || errors.Is(err, errPurgeStopped) {
		var observed returnSettlement
		err = r.Kernel().BackgroundRead(r.Context(), func(b *api.Background) error {
			var err error
			observed, err = observeReturnSettlement(b, run.archive, run.id)
			return err
		})
		if err == nil {
			err = r.Kernel().BackgroundWrite(r.Context(), func(b *api.Background) error {
				return settlePurgeReturn(b, observed, nil, nil)
			})
		}
	}
	if err != nil {
		_ = r.Kernel().BackgroundWrite(r.Context(), func(b *api.Background) error {
			_, e := b.Exec("UPDATE recording_purge_return_progress SET state='interrupted',updated_at=? WHERE return_id=? AND state='running'", b.Now(), run.id)
			return e
		})
	}
}

func (c *recordingCleanup) applyPurgeReturn(r *api.Request, run *purgeReturnRun) (result error) {
	guard := func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return errPurgeStopped
		}
		restored, err := purgeRestored(s)
		if err != nil || restored || run.claim.Check(s) != nil || run.archive.Check() != nil {
			return errPurgeStopped
		}
		return nil
	}
	if err := r.Read(guard); err != nil {
		return errPurgeStopped
	}
	if _, err := run.archive.OpenLayout(true); err != nil {
		return err
	}
	format := recordingcleanup.ReturnFormat
	seen := map[string]bool{}
	work := []returnPlanItem{}
	primary := map[string]returnPlanItem{}
	for _, plan := range run.plan {
		if seen[plan.Hash] {
			format = recordingcleanup.MultipleReturnFormat
		}
		seen[plan.Hash] = true
		if plan.Action != "in-place" {
			work = append(work, plan)
		}
		if plan.Action == "move" {
			primary[plan.Hash] = plan
		}
	}
	begin := &recordingcleanup.ReturnBegin{Kind: "begin", Root: run.root, Chain: run.chain, Recordings: run.recordings}
	journal, err := run.archive.CreateJournal(run.id, format, begin, r.Now())
	if err != nil {
		return err
	}
	defer func() {
		if err := journal.Close(); err != nil {
			result = err
		}
	}()
	for start := 0; start < len(work); start += 64 {
		if err := c.returnBatch(r, run, journal, int64(start/64), work[start:min(start+64, len(work))], primary, guard); err != nil {
			return err
		}
	}
	return nil
}

func (c *recordingCleanup) returnBatch(r *api.Request, run *purgeReturnRun, journal *recordingcleanup.Journal, number int64, items []returnPlanItem,
	primary map[string]returnPlanItem, guard func(*api.Scope) error) error {
	scopes := []api.ClaimResource{}
	seen := map[string]bool{}
	for _, item := range items {
		if !seen[item.Hash] {
			scopes = append(scopes, api.AssetScope(item.Hash))
			seen[item.Hash] = true
		}
	}
	record := recordPurgeClaim(run.id)
	claims := []*api.Claim{}
	defer func() {
		for _, claim := range claims {
			claim.Release()
		}
	}()
	owned := map[string]*api.Claim{}
	claim, err := r.AcquireRecordedClaimFor(r.Context(), "lifecycle", scopes, purgeLease, guard, record)
	if err == nil {
		claims = append(claims, claim)
		for _, scope := range scopes {
			owned[scope.ID] = claim
		}
	} else {
		if !api.IsClaimConflict(err) {
			return err
		}
		for _, scope := range scopes {
			claim, err := r.AcquireRecordedClaimFor(r.Context(), "lifecycle", []api.ClaimResource{scope}, purgeLease, guard, record)
			if err != nil {
				if !api.IsClaimConflict(err) {
					return err
				}
				continue
			}
			claims = append(claims, claim)
			owned[scope.ID] = claim
		}
		stopped := false
		for _, item := range items {
			if owned[item.Hash] == nil {
				if err := setReturnOutcome(r, run.id, item, "in-use"); err != nil {
					return err
				}
				stopped = true
			}
		}
		if stopped {
			return errPurgeStopped
		}
	}
	plan := make([]recordingcleanup.ReturnItem, 0, len(items))
	for _, item := range items {
		if err := r.Read(guard); err != nil {
			return errPurgeStopped
		}
		action := confirmedReturnAction(run.archive, item, primary)
		if action == "" {
			if err := setReturnOutcome(r, run.id, item, observedReturnItem(run.archive, item.ReturnItem)); err != nil {
				return err
			}
			return errPurgeStopped
		}
		plan = append(plan, recordingcleanup.ReturnItem{JournalItem: item.JournalItem, Action: action})
	}
	if err := r.Read(guard); err != nil {
		return errPurgeStopped
	}
	if err := journal.Append(&recordingcleanup.ReturnIntent{Kind: "intent", Batch: number, Items: plan}, r.Now()); err != nil {
		return err
	}
	for i, j := range plan {
		item := items[i]
		claim := owned[item.Hash]
		authorize := func(ctx context.Context) error {
			request := *r
			request.HTTP = r.HTTP.Clone(ctx)
			if err := request.Read(func(s *api.Scope) error {
				if err := guard(s); err != nil {
					return err
				}
				return claim.Check(s)
			}); err != nil {
				return errPurgeStopped
			}
			return nil
		}
		if err := authorize(r.Context()); err != nil {
			return err
		}
		var outcome string
		if j.Action == "matching" {
			outcome = "matching"
			if !returnPublishedMatches(run.archive, item.Hash, item.Published) {
				outcome = observedReturnItem(run.archive, item.ReturnItem)
				err = errPurgeStopped
			}
		} else {
			outcome, err = c.returnOne(r, run, journal, item, authorize)
			if err == nil && outcome != "returned" {
				err = errPurgeStopped
			}
		}
		if save := setReturnOutcome(r, run.id, item, outcome); save != nil {
			return save
		}
		if err != nil {
			return err
		}
	}
	return nil
}

func returnPublishedMatches(archive *recordingcleanup.Archive, hash string, expected *fileeffects.Identity) bool {
	result, err := archive.InspectAsset(hash, expected)
	return err == nil && result.State == "ok"
}

func returnSlotMatches(archive *recordingcleanup.Archive, item recordingcleanup.JournalItem) bool {
	result, err := archive.InspectSlot(item)
	return err == nil && result.State == "ok"
}

func confirmedReturnAction(archive *recordingcleanup.Archive, item returnPlanItem, primary map[string]returnPlanItem) string {
	switch archive.ObserveReturn(item.JournalItem) {
	case "staged":
		if item.Action == "move" && returnSlotMatches(archive, item.JournalItem) {
			return "move"
		}
		first, ok := primary[item.Hash]
		if item.Action == "matching" && ok && item.Published != nil && first.Identity == *item.Published &&
			returnSlotMatches(archive, item.JournalItem) && returnSlotMatches(archive, first.JournalItem) {
			return "matching"
		}
	case "occupied":
		var expected *fileeffects.Identity
		if item.Action == "matching" {
			expected = item.Published
		}
		if returnPublishedMatches(archive, item.Hash, expected) {
			return "matching"
		}
	}
	return ""
}

func (c *recordingCleanup) returnOne(r *api.Request, run *purgeReturnRun, journal *recordingcleanup.Journal, item returnPlanItem, authorize func(context.Context) error) (string, error) {
	options := recordingcleanup.EffectOptions{Runner: c.purgeRunner, Helper: c.purgeHelper, Authorize: authorize}
	report, err := run.archive.Return(r.Context(), item.JournalItem, options)
	observed := observedReturnItem(run.archive, item.ReturnItem)
	switch {
	case errors.Is(err, mediaproc.ErrEffectNotStarted) || report.Outcome == "refused":
		return observed, nil
	case err != nil:
		if observed == "returned" {
			return observed, nil
		}
		return "unknown", nil
	case report.Outcome != "moved":
		if slices.Contains([]string{"returned", "matching", "conflict"}, observed) {
			return observed, nil
		}
		return "unknown", nil
	}
	if err := journal.Append(&recordingcleanup.BatchReceipt{Kind: "receipt", Hash: item.Hash, Item: item.Item, Result: "returned"}, r.Now()); err != nil {
		return observed, err
	}
	return observedReturnItem(run.archive, item.ReturnItem), nil
}

func setReturnOutcome(r *api.Request, id string, item returnPlanItem, outcome string) error {
	return r.Kernel().BackgroundWrite(r.Context(), func(b *api.Background) error {
		_, err := b.Exec("UPDATE recording_purge_return_items SET outcome=?,updated_at=? WHERE return_id=? AND owner=? AND item_id=?",
			outcome, b.Now(), id, item.Owner, item.Item)
		return err
	})
}
