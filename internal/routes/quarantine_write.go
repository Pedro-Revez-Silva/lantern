package routes

import (
	"context"
	"errors"
	"path/filepath"
	"reflect"
	"strconv"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/librarycleanup"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
)

func putQuarantinePreview(w *api.Writing, action, note string, snapshot any) (id, checksum string, expires int64, err error) {
	now := w.Now()
	if _, err := w.Exec("DELETE FROM media_quarantine_previews WHERE confirmed_at IS NULL AND expires_at<=?", now); err != nil {
		return "", "", 0, err
	}
	var pending int
	if err := w.QueryRow("SELECT COUNT(*) FROM media_quarantine_previews WHERE profile_id=? AND confirmed_at IS NULL", w.Profile.ID).Scan(&pending); err != nil {
		return "", "", 0, err
	}
	if pending >= 20 {
		return "", "", 0, api.Fail(429, "Finish or wait for an existing recovery review before creating another.")
	}
	id = newID()
	proof := jsjson.NewObject()
	proof.Set("key", id)
	proof.Set("actor", w.Profile.ID)
	proof.Set("account", w.Profile.AccountID)
	proof.Set("action", action)
	proof.Set("snapshot", snapshot)
	proof.Set("now", now)
	digest, err := cleanupDigest(proof)
	if err != nil {
		return "", "", 0, err
	}
	data, err := jsjson.Marshal(snapshot)
	if err != nil {
		return "", "", 0, err
	}
	expires = now + libraryReviewMS
	_, err = w.Exec("INSERT INTO media_quarantine_previews VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL)",
		id, w.Profile.ID, w.Profile.AccountID, action, string(data), digest, note, now, expires)
	return id, digest, expires, err
}

func quarantineReviewOf(snapshot quarantineSnapshot, id, digest string, expires int64) quarantineReview {
	review := quarantineReview{ID: id, Action: snapshot.Action, LibraryID: snapshot.LibraryID, Digest: digest, ExpiresAt: expires,
		Files: snapshot.Files, Entries: len(snapshot.Entries), Note: snapshot.Note, Explanation: quarantineExplanation}
	if snapshot.From != nil {
		review.OperationID = &snapshot.From.OperationID
		review.Explanation = quarantineRecoveryExplanation
	}
	physical := map[[2]string]bool{}
	for _, entry := range snapshot.Entries {
		switch {
		case len(entry.Slot) > 5 && entry.Slot[:5] == "side-":
			review.Captions++
			continue
		case len(entry.Slot) > 6 && entry.Slot[:6] == "alias-":
			review.Aliases++
		}
		key := [2]string{entry.Identity.Device, entry.Identity.Inode}
		if !physical[key] {
			review.Bytes += api.Number(entry.Identity.Size)
			physical[key] = true
		}
	}
	return review
}

func (c *libraryCleanup) previewQuarantine(r *api.Request, ids []string, note string) (api.Response, error) {
	if err := r.Read(func(s *api.Scope) error { return c.requireLifecycleActive(r.Kernel(), s) }); err != nil {
		return api.Response{}, err
	}
	plan, err := c.planQuarantine(r, ids, note, true)
	if err != nil {
		return api.Response{}, err
	}
	if err := r.Read(func(s *api.Scope) error {
		return c.requireReconciled(s, librarycleanup.Configuration{LibraryID: plan.LibraryID, Identity: plan.Configuration}, nil)
	}); err != nil {
		return api.Response{}, err
	}
	claim, err := r.AcquireClaim(r.Context(), "conversion", plan.resources(), libraryLifecycleAdmin)
	if err != nil {
		return api.Response{}, err
	}
	defer claim.Release()
	checked, err := c.planQuarantine(r, ids, note, false)
	if err != nil {
		return api.Response{}, err
	}
	if !sameQuarantineEvidence(plan.wire(), checked.wire()) {
		return api.Response{}, quarantineChanged()
	}
	var id, digest string
	var expires int64
	err = r.Write(func(w *api.Writing) error {
		if err := claim.Check(&w.Scope); err != nil {
			return err
		}
		if err := libraryLifecycleAdmin(&w.Scope); err != nil {
			return err
		}
		if err := c.requireLifecycleActive(r.Kernel(), w); err != nil {
			return err
		}
		if err := c.checkQuarantineBindings(w, checked, true); err != nil {
			return err
		}
		var err error
		id, digest, expires, err = putQuarantinePreview(w, "quarantine", checked.Note, checked.wire())
		return err
	})
	return purgeResponse(201, quarantineReviewOf(checked, id, digest, expires), err)
}

func (c *libraryCleanup) previewRecovery(r *api.Request, operation, note string) (api.Response, error) {
	original, err := c.readOriginalQuarantine(r, operation)
	if err != nil {
		return api.Response{}, err
	}
	release, err := c.acquireLibrary(original.LibraryID)
	if err != nil {
		return api.Response{}, err
	}
	defer release()
	config, err := c.quarantineConfig(original.LibraryID)
	if err != nil {
		return api.Response{}, err
	}
	if config.Identity != original.Configuration {
		return api.Response{}, api.Fail(409, quarantineReconcileFirst)
	}
	journal, err := c.readJournal(r, config)
	if err != nil {
		return api.Response{}, err
	}
	defer journal.Close()
	head, err := journal.Head()
	if err != nil {
		return api.Response{}, err
	}
	if err := r.Read(func(s *api.Scope) error { return c.requireReconciled(s, config, &head) }); err != nil {
		return api.Response{}, err
	}
	snapshot, err := c.planRecovery(r, original, operation, note, config, journal)
	if err != nil {
		return api.Response{}, err
	}
	if err := r.Read(func(s *api.Scope) error {
		return quarantineClaims(s, snapshot, "This media has unresolved ownership. Finish that work before recovery.")
	}); err != nil {
		return api.Response{}, err
	}
	var id, digest string
	var expires int64
	err = r.Write(func(w *api.Writing) error {
		if err := libraryLifecycleAdmin(&w.Scope); err != nil {
			return err
		}
		if err := c.checkQuarantineBindings(w, snapshot, false); err != nil {
			return err
		}
		var err error
		id, digest, expires, err = putQuarantinePreview(w, "recover", snapshot.Note, snapshot.wire())
		return err
	})
	return purgeResponse(201, quarantineReviewOf(snapshot, id, digest, expires), err)
}

func (c *libraryCleanup) checkQuarantineBindings(s interface {
	recordingQueries
	Now() int64
}, snapshot quarantineSnapshot, keeps bool) error {
	bindings, err := c.quarantineBindings(s, snapshot.FileIDs)
	if err != nil {
		return err
	}
	if bindings != snapshot.Bindings {
		return quarantineChanged()
	}
	if keeps {
		current, err := quarantineKeptDigest(s)
		if err != nil {
			return err
		}
		if current != snapshot.Keeps {
			return quarantineChanged()
		}
		return quarantineActivity(s, snapshot.FileIDs, s.Now())
	}
	return nil
}

func quarantinePreviewRow(s *api.Scope, id, action string) (media.Row, error) {
	return firstRow(s, "SELECT * FROM media_quarantine_previews WHERE id=? AND profile_id=? AND account_id=? AND action=?",
		id, s.Profile.ID, s.Profile.AccountID, action)
}

func (c *libraryCleanup) confirmQuarantine(r *api.Request, action, id, digest string) (api.Response, error) {
	return c.confirmQuarantineWithReceipt(r, r, action, id, digest)
}

func (c *libraryCleanup) confirmQuarantineWithReceipt(r, receipt *api.Request, action, id, digest string) (api.Response, error) {
	var snapshot quarantineSnapshot
	var purge libraryPurgeSnapshot
	var saved string
	err := r.Read(func(s *api.Scope) error {
		if err := libraryLifecycleAdmin(s); err != nil {
			return err
		}
		row, err := quarantinePreviewRow(s, id, action)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(404, "This review is unavailable.")
		}
		if scanText(row, "digest") != digest {
			return api.Fail(409, "This review changed. Review again.")
		}
		if !row["confirmed_at"].IsNull() {
			saved = scanText(row, "operation_id")
			return nil
		}
		if api.Number(row["expires_at"].JS()) <= float64(s.Now()) {
			return api.Fail(409, "This review expired. Review again.")
		}
		if action == "purge" {
			purge, err = decodeLibraryPurgeSnapshot(row)
		} else {
			snapshot, err = decodeQuarantineSnapshot(row)
		}
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if saved != "" {
		c.mu.Lock()
		run := c.confirmations[id]
		c.mu.Unlock()
		if run != nil {
			return c.awaitQuarantine(receipt, run)
		}
		return c.quarantineReceipt(receipt, saved, true)
	}
	if action != "purge" && (snapshot.Action != action || len(snapshot.FileIDs) == 0 || len(snapshot.Entries) == 0) {
		return api.Response{}, quarantineChanged()
	}
	result, owner := c.beginConfirmation(id)
	if !owner {
		return c.awaitQuarantine(receipt, result)
	}
	defer c.endConfirmation(id, result)
	result.err = r.Read(func(s *api.Scope) error {
		if err := libraryLifecycleAdmin(s); err != nil {
			return err
		}
		row, err := quarantinePreviewRow(s, id, action)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(404, "This review is unavailable.")
		}
		if !row["confirmed_at"].IsNull() {
			result.op = scanText(row, "operation_id")
		}
		return nil
	})
	if result.err != nil {
		return api.Response{}, result.err
	}
	if result.op != "" {
		return c.quarantineReceipt(receipt, result.op, true)
	}
	if action == "purge" {
		result.op, result.err = c.executeLibraryPurge(r, id, digest, purge)
	} else {
		result.op, result.err = c.executeQuarantine(r, id, digest, snapshot)
	}
	if result.err != nil {
		return api.Response{}, result.err
	}
	return c.quarantineReceipt(receipt, result.op, false)
}

func (c *libraryCleanup) awaitQuarantine(r *api.Request, run *quarantineConfirmation) (api.Response, error) {
	select {
	case <-run.done:
		if run.err != nil {
			return api.Response{}, run.err
		}
		return c.quarantineReceipt(r, run.op, true)
	case <-r.Context().Done():
		return api.Response{}, r.Context().Err()
	}
}

type quarantineRun struct {
	quarantineExecution
	snapshot quarantineSnapshot
}

type quarantineExecution struct {
	config    librarycleanup.Configuration
	journal   *librarycleanup.Journal
	preview   string
	review    string
	head      librarycleanup.Head
	operation string
	item      string
	epoch     int64
	actor     string
	claim     *api.Claim
}

func (c *libraryCleanup) recheckQuarantinePlan(r *api.Request, run *quarantineRun) error {
	snapshot := run.snapshot
	if snapshot.Action == "quarantine" {
		checked, err := c.planQuarantine(r, snapshot.FileIDs, snapshot.Note, true)
		if err != nil {
			return err
		}
		checked.Prior = snapshot.Prior
		if !sameQuarantineEvidence(checked.wire(), snapshot.wire()) {
			return quarantineChanged()
		}
		return nil
	}
	if snapshot.From == nil {
		return quarantineChanged()
	}
	original, err := c.readOriginalQuarantine(r, snapshot.From.OperationID)
	if err != nil {
		return err
	}
	checked, err := c.planRecovery(r, original, snapshot.From.OperationID, snapshot.Note, run.config, run.journal)
	if err != nil {
		return err
	}
	if !sameQuarantineEvidence(checked.Entries, snapshot.Entries) || !sameQuarantineEvidence(checked.Observed, snapshot.Observed) {
		return quarantineChanged()
	}
	return nil
}

func (c *libraryCleanup) executeQuarantine(r *api.Request, id, digest string, snapshot quarantineSnapshot) (string, error) {
	release, err := c.acquireLibrary(snapshot.LibraryID)
	if err != nil {
		return "", err
	}
	defer release()
	config, err := c.quarantineConfig(snapshot.LibraryID)
	if err != nil {
		return "", err
	}
	if config.Identity != snapshot.Configuration {
		return "", api.Fail(409, quarantineReconcileFirst)
	}
	if snapshot.Action == "quarantine" {
		if err := r.Read(func(s *api.Scope) error { return c.requireLifecycleActive(r.Kernel(), s) }); err != nil {
			return "", err
		}
	}
	journal, err := c.readJournal(r, config)
	if err != nil {
		return "", err
	}
	defer journal.Close()
	head, err := journal.Head()
	if err != nil {
		return "", err
	}
	run := &quarantineRun{snapshot: snapshot, quarantineExecution: quarantineExecution{config: config, journal: journal, preview: id, review: digest,
		head: head, operation: newID(), item: newID()}}
	if err := r.Read(func(s *api.Scope) error { return c.requireReconciled(s, config, &head) }); err != nil {
		return "", err
	}
	if err := c.recheckQuarantinePlan(r, run); err != nil {
		return "", err
	}
	run.claim, err = r.AcquireRecordedClaimFor(r.Context(), "lifecycle", snapshot.resources(), 30000,
		func(s *api.Scope) error { return c.checkQuarantineReservation(r.Kernel(), s, run) },
		func(w *api.Writing, reference api.ClaimReference) error {
			return insertQuarantineOperation(w, run, reference)
		})
	if err != nil {
		return "", err
	}
	settled := c.markOperation(run.operation)
	defer run.claim.Release()
	defer settled()
	if err := c.runQuarantine(r, run); err != nil {
		return "", err
	}
	return run.operation, nil
}

func (c *libraryCleanup) checkQuarantineReservation(k *api.Kernel, s *api.Scope, run *quarantineRun) error {
	if err := libraryLifecycleAdmin(s); err != nil {
		return err
	}
	snapshot := run.snapshot
	now, err := quarantinePreviewRow(s, run.preview, snapshot.Action)
	if err != nil {
		return err
	}
	if now == nil || scanText(now, "digest") != run.review || !now["confirmed_at"].IsNull() || api.Number(now["expires_at"].JS()) <= float64(s.Now()) {
		return api.Fail(409, "This review changed or expired. Review again.")
	}
	move := snapshot.Action == "quarantine"
	if move {
		if err := c.requireLifecycleActive(k, s); err != nil {
			return err
		}
	}
	if err := c.checkQuarantineBindings(s, snapshot, move); err != nil {
		return err
	}
	prior, err := quarantinePriorAvailability(s, snapshot.FileIDs)
	if err != nil {
		return err
	}
	if !reflect.DeepEqual(prior, snapshot.Prior) {
		return quarantineChanged()
	}
	return c.requireReconciled(s, run.config, &run.head)
}

func insertQuarantineOperation(w *api.Writing, run *quarantineRun, reference api.ClaimReference) error {
	snapshot := run.snapshot
	if err := run.reserveEpoch(w); err != nil {
		return err
	}
	journal, err := quarantineJournalRow(w, snapshot.LibraryID)
	if err != nil {
		return err
	}
	now := w.Now()
	if journal == nil {
		restored, err := quarantineSetting(w, "media_lifecycle_restored")
		if err != nil {
			return err
		}
		if _, err := w.Exec("INSERT INTO media_quarantine_journals VALUES (?,?,?,?,?,?)",
			snapshot.LibraryID, run.config.Identity, run.head.Sequence, run.head.Hash, now, restored); err != nil {
			return err
		}
	}
	snapshot.ItemID = run.item
	evidence, err := jsjson.Marshal(snapshot.wire())
	if err != nil {
		return err
	}
	if _, err := w.Exec(`INSERT INTO media_quarantine_operations (id,preview_id,profile_id,account_id,library_id,action,epoch,snapshot,state,message,claim_id,claim_owner,created_at,updated_at,result)
		VALUES (?,?,?,?,?,?,?,?,'claimed',?,?,?,?,?,'{}')`, run.operation, run.preview, w.Profile.ID, w.Profile.AccountID,
		snapshot.LibraryID, snapshot.Action, run.epoch, string(evidence), quarantineOperationMessages["claimed"], reference.ID, reference.Owner, now, now); err != nil {
		return err
	}
	if _, err := w.Exec("UPDATE media_quarantine_previews SET confirmed_at=?,operation_id=? WHERE id=?", now, run.operation, run.preview); err != nil {
		return err
	}
	for _, file := range snapshot.FileIDs {
		if err := quarantineAvailability(w, file, "pending", run.operation); err != nil {
			return err
		}
	}
	return quarantineAudit(w, run.operation, run.actor, "claimed", struct {
		Action string `json:"action"`
		Files  int    `json:"files"`
	}{snapshot.Action, len(snapshot.FileIDs)})
}

func (run *quarantineExecution) reserveEpoch(w *api.Writing) error {
	raw, err := quarantineSetting(w, "media_lifecycle_epoch")
	if err != nil {
		return err
	}
	epoch, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || epoch < 0 || epoch >= 9007199254740991 {
		return api.Fail(503, "Library recovery evidence is unreadable. Existing media and evidence are preserved.")
	}
	run.epoch, run.actor = epoch+1, w.Profile.ID
	_, err = w.Exec("UPDATE settings SET value=? WHERE key='media_lifecycle_epoch'", strconv.FormatInt(run.epoch, 10))
	return err
}

func (c *libraryCleanup) guardQuarantine(r *api.Request, run *quarantineRun) error {
	return r.Read(func(s *api.Scope) error {
		if err := run.claim.Check(s); err != nil {
			return err
		}
		if err := libraryLifecycleAdmin(s); err != nil {
			return err
		}
		move := run.snapshot.Action == "quarantine"
		if move {
			if err := c.requireLifecycleActive(r.Kernel(), s); err != nil {
				return err
			}
		}
		op, err := quarantineOperationRow(s, run.operation)
		if err != nil {
			return err
		}
		if state := scanText(op, "state"); state != "claimed" && state != "moving" {
			return api.Fail(409, "This operation changed.")
		}
		if err := c.checkQuarantineBindings(s, run.snapshot, move); err != nil {
			return err
		}
		for _, id := range run.snapshot.FileIDs {
			row, err := firstRow(s, "SELECT state,operation_id FROM media_file_availability WHERE file_id=?", id)
			if err != nil {
				return err
			}
			if scanText(row, "state") != "pending" || scanText(row, "operation_id") != run.operation {
				return quarantineChanged()
			}
		}
		return nil
	})
}

func (run *quarantineExecution) withClaim(k *api.Kernel, write func(*api.Writing) error) error {
	return k.BackgroundWrite(run.claim.Context(), func(b *api.Background) error {
		w := b.As(api.Profile{ID: run.actor})
		if err := run.claim.Check(&w.Scope); err != nil {
			return err
		}
		return write(w)
	})
}

func (run *quarantineExecution) claimGuard(k *api.Kernel) librarycleanup.Guard {
	return func() error {
		return k.BackgroundRead(run.claim.Context(), run.claim.CheckBackground)
	}
}

func (c *libraryCleanup) runQuarantine(r *api.Request, run *quarantineRun) error {
	written, err := c.applyQuarantine(r, run)
	if err == nil || written {
		return err
	}
	if _, invalidJournal := run.journal.Head(); invalidJournal != nil {
		return err
	}
	message := quarantineOperationMessages["not-moved"]
	var refusal *api.Error
	if errors.As(err, &refusal) {
		message += " " + refusal.Message
	}
	return run.withClaim(r.Kernel(), func(w *api.Writing) error {
		for _, id := range run.snapshot.FileIDs {
			prior := run.snapshot.Prior[id]
			state := "available"
			if prior.State != nil {
				state = *prior.State
			}
			if err := quarantineAvailability(w, id, state, run.operation); err != nil {
				return err
			}
			if prior.State == nil && prior.Present == 0 {
				if _, err := w.Exec("UPDATE files SET present=0 WHERE id=?", id); err != nil {
					return err
				}
			}
		}
		if _, err := w.Exec("UPDATE media_quarantine_operations SET state='not-moved',message=?,result='{}',updated_at=? WHERE id=?",
			message, w.Now(), run.operation); err != nil {
			return err
		}
		detail := jsjson.NewObject()
		detail.Set("message", message)
		return quarantineAudit(w, run.operation, run.actor, "not-moved", detail)
	})
}

func (c *libraryCleanup) applyQuarantine(r *api.Request, run *quarantineRun) (bool, error) {
	guard := func() error { return c.guardQuarantine(r, run) }
	if err := guard(); err != nil {
		return false, err
	}
	snapshot := run.snapshot
	move := snapshot.Action == "quarantine"
	key := librarycleanup.ItemKey{OperationID: run.operation, ItemID: run.item}
	target := key
	all := snapshot.Entries
	if !move {
		target = *snapshot.From
		items, err := run.journal.Items()
		if err != nil {
			return false, err
		}
		for _, item := range items {
			if item.Intent.ItemKey == target {
				all = item.Intent.Entries
				break
			}
		}
	}
	for _, entry := range snapshot.Entries {
		root, path := run.config.SourceRoot, entry.SourceRelative
		if !move {
			root, path = run.config.Root, librarycleanup.StagedRelative(target, entry.Slot)
		}
		current, _, err := inspectQuarantinePath(root, filepath.Join(root, path))
		if err != nil {
			return false, err
		}
		if current != entry.Identity {
			return false, quarantineChanged()
		}
	}
	item := librarycleanup.OperationItem{ItemKey: key, Epoch: run.epoch}
	intent := librarycleanup.Intent{OperationItem: item, Action: snapshot.Action}
	if move {
		intent.Entries = snapshot.Entries
	} else {
		intent.From = target
	}
	head, _, err := run.journal.WriteIntent(intent, run.head, r.Now(), guard)
	if err != nil {
		return head.Sequence > run.head.Sequence, err
	}
	k := r.Kernel()
	if err := run.withClaim(k, func(w *api.Writing) error {
		if err := persistQuarantineWitness(w, snapshot.LibraryID, head); err != nil {
			return err
		}
		if _, err := w.Exec("UPDATE media_quarantine_operations SET state='moving',message=?,updated_at=? WHERE id=? AND state='claimed'",
			quarantineOperationMessages["moving"], w.Now(), run.operation); err != nil {
			return err
		}
		detail := jsjson.NewObject()
		detail.Set("sequence", head.Sequence)
		return quarantineAudit(w, run.operation, run.actor, "intent", detail)
	}); err != nil {
		return true, err
	}
	var occupied, uncertain bool
	if !move || run.journal.PrepareItem(key, guard) == nil {
		for _, entry := range snapshot.Entries {
			report, err := c.moveQuarantine(r, run, target, entry, guard)
			if err != nil {
				uncertain = !errors.Is(err, mediaproc.ErrEffectNotStarted)
				break
			}
			occupied = report.Reason == "occupied"
			uncertain = report.Outcome == "uncertain"
			if report.Outcome != "moved" {
				break
			}
		}
	}
	observed, err := run.journal.Observe(target, run.claimGuard(k))
	if err != nil {
		observed = nil
	}
	outcome := classifyQuarantine(snapshot, all, observed, uncertain, occupied)
	state := outcome.State
	switch state {
	case "quarantined":
		state = "staged"
	case "recovered":
		state = "restored"
	}
	_, _, _ = run.journal.WriteOutcome(librarycleanup.Outcome{OperationItem: item, State: state}, head, r.Now(), run.claimGuard(k))
	finalHead, headErr := run.journal.Head()
	var witness *librarycleanup.Head
	if headErr == nil {
		witness = &finalHead
	}
	return true, projectQuarantine(k, run, outcome, witness)
}

func (c *libraryCleanup) moveQuarantine(r *api.Request, run *quarantineRun, target librarycleanup.ItemKey, entry librarycleanup.Entry, check librarycleanup.Guard) (mediaproc.FileEffectReport, error) {
	lifetime, err := run.journal.EffectLease(check)
	if err != nil {
		return mediaproc.FileEffectReport{}, errors.Join(mediaproc.ErrEffectNotStarted, err)
	}
	defer lifetime.Close()
	config := run.config
	sourceRoot, destinationRoot, source, destination := config.SourceRoot, config.Root, config.Source, config.Destination
	sourcePath, destinationPath := entry.SourceRelative, librarycleanup.StagedRelative(target, entry.Slot)
	if run.snapshot.Action == "recover" {
		sourceRoot, destinationRoot, source, destination = destinationRoot, sourceRoot, destination, source
		sourcePath, destinationPath = destinationPath, sourcePath
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stop := context.AfterFunc(run.claim.Context(), cancel)
	defer stop()
	id := entry.Identity
	return c.effects.RunFileEffect(ctx, mediaproc.FileEffectJob{
		Helper: config.Helper, Action: mediaproc.MoveFile, Lifetime: lifetime,
		Arguments: []string{sourceRoot, destinationRoot, sourcePath, destinationPath, source.Device, source.Inode,
			destination.Device, destination.Inode, id.Device, id.Inode, id.Size, id.Mtime, strconv.Itoa(id.Links)},
		Authorize: func(ctx context.Context) error {
			if err := ctx.Err(); err != nil {
				return err
			}
			if err := check(); err != nil {
				return err
			}
			if err := run.journal.Verify(); err != nil {
				return err
			}
			return ctx.Err()
		},
	})
}

func projectQuarantine(k *api.Kernel, run *quarantineRun, outcome quarantineOutcome, head *librarycleanup.Head) error {
	return run.withClaim(k, func(w *api.Writing) error {
		if head != nil {
			if err := persistQuarantineWitness(w, run.snapshot.LibraryID, *head); err != nil {
				return err
			}
		}
		for _, id := range run.snapshot.FileIDs {
			state := outcome.Result.Files[id]
			if state == "" {
				state = "unknown"
			} else if prior := run.snapshot.Prior[id].State; state == "available" && run.snapshot.Action == "quarantine" && prior != nil {
				state = *prior
			}
			if err := quarantineAvailability(w, id, state, run.operation); err != nil {
				return err
			}
		}
		raw, err := quarantineResultJSON(outcome.Result, run.snapshot.FileIDs)
		if err != nil {
			return err
		}
		if _, err := w.Exec("UPDATE media_quarantine_operations SET state=?,message=?,result=?,updated_at=? WHERE id=?",
			outcome.State, quarantineOperationMessages[outcome.State], string(raw), w.Now(), run.operation); err != nil {
			return err
		}
		var sequence any
		if head != nil {
			sequence = head.Sequence
		}
		details := jsjson.NewObject()
		details.Set("state", outcome.State)
		details.Set("sequence", sequence)
		return quarantineAudit(w, run.operation, run.actor, "projected", details)
	})
}
