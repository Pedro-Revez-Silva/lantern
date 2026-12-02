package routes

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"strconv"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/librarycleanup"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
)

type libraryPurgeRun struct {
	quarantineExecution
	plan  libraryPurgeSnapshot
	roots media.Configuration
}

func (c *libraryCleanup) checkLibraryPurgeBinding(k *api.Kernel, s *api.Scope, plan libraryPurgeSnapshot) error {
	if err := libraryLifecycleAdmin(s); err != nil {
		return err
	}
	if err := c.requireLifecycleActive(k, s); err != nil {
		return err
	}
	policy, err := requireLibraryPurge(s, &plan.PolicyRevision)
	if err != nil {
		return err
	}
	if retentionNumber(policy, "dwell_ms") != plan.DwellMS || float64(s.Now()) < plan.RetainedSince+float64(plan.DwellMS) {
		return quarantineChanged()
	}
	bindings, err := c.quarantineBindings(s, plan.FileIDs)
	if err != nil {
		return err
	}
	keeps, err := quarantineKeptDigest(s)
	if err != nil {
		return err
	}
	if bindings != plan.Bindings || keeps != plan.Keeps {
		return quarantineChanged()
	}
	return nil
}

func (c *libraryCleanup) executeLibraryPurge(r *api.Request, id, digest string, reviewed libraryPurgeSnapshot) (string, error) {
	if reviewed.Action != "purge" || len(reviewed.FileIDs) == 0 || len(reviewed.Entries) == 0 {
		return "", quarantineChanged()
	}
	release, err := c.acquireLibrary(reviewed.LibraryID)
	if err != nil {
		return "", err
	}
	defer release()
	config, err := c.quarantineConfig(reviewed.LibraryID)
	if err != nil {
		return "", err
	}
	if config.Identity != reviewed.Configuration {
		return "", api.Fail(409, quarantineReconcileFirst)
	}
	if err := r.Read(func(s *api.Scope) error {
		if err := libraryLifecycleAdmin(s); err != nil {
			return err
		}
		if err := c.requireLifecycleActive(r.Kernel(), s); err != nil {
			return err
		}
		_, err := requireLibraryPurge(s, &reviewed.PolicyRevision)
		return err
	}); err != nil {
		return "", err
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
	checked, err := c.captureLibraryPurge(r, reviewed.From.OperationID, reviewed.Note, config, journal)
	if err != nil {
		return "", err
	}
	if !sameQuarantineEvidence(checked.wire(), reviewed.wire()) {
		return "", quarantineChanged()
	}
	run := &libraryPurgeRun{plan: reviewed, roots: c.media.Resolve(), quarantineExecution: quarantineExecution{
		config: config, journal: journal, head: head, preview: id, review: digest, operation: newID(), item: newID(),
	}}
	run.claim, err = r.AcquireRecordedClaimFor(r.Context(), "lifecycle", reviewed.resources(), 30000,
		func(s *api.Scope) error { return c.checkLibraryPurgeReservation(r.Kernel(), s, run) },
		func(w *api.Writing, reference api.ClaimReference) error {
			return insertLibraryPurgeOperation(w, run, reference)
		})
	if err != nil {
		return "", err
	}
	complete := c.markOperation(run.operation)
	defer run.claim.Release()
	defer complete()
	written, err := c.runLibraryPurge(r, run)
	if err == nil {
		return run.operation, nil
	}
	if written {
		return "", err
	}
	if _, broken := run.journal.Head(); broken != nil {
		return "", err
	}
	if err := abandonLibraryPurge(r.Kernel(), run, err); err != nil {
		return "", err
	}
	return run.operation, nil
}

func (c *libraryCleanup) checkLibraryPurgeReservation(k *api.Kernel, s *api.Scope, run *libraryPurgeRun) error {
	if err := libraryLifecycleAdmin(s); err != nil {
		return err
	}
	row, err := quarantinePreviewRow(s, run.preview, "purge")
	if err != nil {
		return err
	}
	if row == nil || scanText(row, "digest") != run.review || row["confirmed_at"].JS() != nil || api.Number(row["expires_at"].JS()) <= float64(s.Now()) {
		return api.Fail(409, "This review changed or expired. Review again.")
	}
	if err := c.checkLibraryPurgeBinding(k, s, run.plan); err != nil {
		return err
	}
	for _, id := range run.plan.FileIDs {
		row, err := quarantineCurrent(s, id)
		if err != nil {
			return err
		}
		prior := run.plan.Prior[id]
		if scanText(row, "state") != prior.State || scanText(row, "operation_id") != prior.OperationID {
			return quarantineChanged()
		}
	}
	return c.requireReconciled(s, run.config, &run.head)
}

func insertLibraryPurgeOperation(w *api.Writing, run *libraryPurgeRun, reference api.ClaimReference) error {
	if err := run.reserveEpoch(w); err != nil {
		return err
	}
	plan := run.plan
	plan.ItemID = run.item
	proof, err := jsjson.Marshal(plan.wire())
	if err != nil {
		return err
	}
	now := w.Now()
	_, err = w.Exec(`INSERT INTO media_quarantine_operations (id,preview_id,profile_id,account_id,library_id,action,epoch,snapshot,state,message,claim_id,claim_owner,created_at,updated_at,result)
		VALUES (?,?,?,?,?,'purge',?,?,'claimed',?,?,?,?,?,'{}')`, run.operation, run.preview, w.Profile.ID, w.Profile.AccountID, plan.LibraryID, run.epoch, string(proof),
		libraryPurgeMessages["claimed"], reference.ID, reference.Owner, now, now)
	if err != nil {
		return err
	}
	if _, err := w.Exec("UPDATE media_quarantine_previews SET confirmed_at=?,operation_id=? WHERE id=?", now, run.operation, run.preview); err != nil {
		return err
	}
	for _, id := range plan.FileIDs {
		if err := quarantineAvailability(w, id, "pending", run.operation); err != nil {
			return err
		}
	}
	return quarantineAudit(w, run.operation, run.actor, "claimed", retentionObject("action", "purge", "files", len(plan.FileIDs), "entries", len(plan.Entries)))
}

func (c *libraryCleanup) guardLibraryPurge(r *api.Request, run *libraryPurgeRun) error {
	return r.Read(func(s *api.Scope) error {
		if err := run.claim.Check(s); err != nil {
			return err
		}
		if err := c.checkLibraryPurgeBinding(r.Kernel(), s, run.plan); err != nil {
			return err
		}
		op, err := quarantineOperationRow(s, run.operation)
		if err != nil {
			return err
		}
		if !slices.Contains([]string{"claimed", "moving"}, scanText(op, "state")) {
			return api.Fail(409, "This operation changed.")
		}
		if err := quarantineActivity(s, run.plan.FileIDs, s.Now()); err != nil {
			return err
		}
		locate := c.retainedPurgeLocator(s, run.roots)
		for _, id := range run.plan.FileIDs {
			row, err := quarantineCurrent(s, id)
			if err != nil {
				return err
			}
			identity, present := run.plan.Protect[id]
			if !present || scanText(row, "state") != "pending" || scanText(row, "operation_id") != run.operation {
				return quarantineChanged()
			}
			protection, err := fileProtection(s, id, &arrFileProof{Device: identity.Device, Inode: identity.Inode}, locate)
			if err != nil {
				return err
			}
			if protection != fileUnprotected {
				return quarantineChanged()
			}
		}
		return nil
	})
}

func (c *libraryCleanup) runLibraryPurge(r *api.Request, run *libraryPurgeRun) (bool, error) {
	guard := func() error { return c.guardLibraryPurge(r, run) }
	if err := guard(); err != nil {
		return false, err
	}
	plan := run.plan
	for _, entry := range plan.Entries {
		path := filepath.Join(run.config.Root, librarycleanup.StagedRelative(plan.From, entry.Slot))
		actual, _, err := inspectQuarantinePath(run.config.Root, path)
		if err != nil {
			return false, err
		}
		if actual != entry.Identity {
			return false, quarantineChanged()
		}
	}
	item := librarycleanup.OperationItem{ItemKey: librarycleanup.ItemKey{OperationID: run.operation, ItemID: run.item}, Epoch: run.epoch}
	intent := librarycleanup.Intent{OperationItem: item, Action: "purge", From: plan.From}
	for _, entry := range plan.Entries {
		intent.PurgeEntries = append(intent.PurgeEntries, librarycleanup.PurgeEntry{
			Slot: entry.Slot, Hold: libraryPurgeHold(run.operation, entry.Slot), Identity: entry.Identity,
		})
	}
	head, _, err := run.journal.WriteIntent(intent, run.head, r.Now(), guard)
	if err != nil {
		return head.Sequence > run.head.Sequence, err
	}
	k := r.Kernel()
	if err := run.withClaim(k, func(w *api.Writing) error {
		if err := persistQuarantineWitness(w, plan.LibraryID, head); err != nil {
			return err
		}
		if _, err := w.Exec("UPDATE media_quarantine_operations SET state='moving',message=?,updated_at=? WHERE id=? AND state='claimed'",
			libraryPurgeMessages["moving"], w.Now(), run.operation); err != nil {
			return err
		}
		return quarantineAudit(w, run.operation, run.actor, "intent", retentionObject("sequence", head.Sequence))
	}); err != nil {
		return true, err
	}
	claimGuard := run.claimGuard(k)
	reported := []string{}
	links := map[libraryRetentionIdentity]int{}
	for _, entry := range plan.Entries {
		links[libraryRetentionIdentity{entry.Identity.Device, entry.Identity.Inode}] = entry.Identity.Links
	}
	for _, entry := range plan.Entries {
		if err := guard(); err != nil {
			break
		}
		key := libraryRetentionIdentity{entry.Identity.Device, entry.Identity.Inode}
		entry.Identity.Links = links[key]
		report, err := c.removeLibraryPurgeEntry(r, run, entry, guard)
		if err != nil || report.Outcome != "purged" {
			break
		}
		reported = append(reported, entry.Slot)
		links[key]--
		stopped := guard() != nil
		record := librarycleanup.Receipt{OperationItem: item, Slot: entry.Slot, Result: "removed"}
		next, _, err := run.journal.WriteReceipt(record, head, r.Now(), claimGuard)
		if err != nil {
			break
		}
		head = next
		if stopped {
			break
		}
	}
	observed, err := run.journal.ObservePurge(item.ItemKey, claimGuard)
	if err != nil {
		observed = nil
	}
	outcome := classifyLibraryPurge(plan.Entries, observed, reported, plan.FileIDs, plan.Slots, plan.RemovedBefore, plan.Prior)
	current, err := run.journal.Head()
	if err == nil {
		_, _, _ = run.journal.WriteOutcome(librarycleanup.Outcome{OperationItem: item, State: outcome.State}, current, r.Now(), claimGuard)
	}
	var witness *librarycleanup.Head
	final, err := run.journal.Head()
	if err == nil {
		witness = &final
	}
	return true, projectLibraryPurge(k, run, outcome, witness)
}

func libraryPurgeHold(operation, slot string) string {
	return ".hold-" + operation + "-" + slot
}

func (c *libraryCleanup) removeLibraryPurgeEntry(r *api.Request, run *libraryPurgeRun, entry libraryPurgeEntry, guard librarycleanup.Guard) (mediaproc.FileEffectReport, error) {
	lifetime, err := run.journal.EffectLease(guard)
	if err != nil {
		return mediaproc.FileEffectReport{}, err
	}
	defer lifetime.Close()
	config := run.config
	id := entry.Identity
	base := filepath.Join("items", run.plan.From.OperationID, run.plan.From.ItemID)
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stop := context.AfterFunc(run.claim.Context(), cancel)
	defer stop()
	return c.effects.RunFileEffect(ctx, mediaproc.FileEffectJob{
		Helper: config.Helper, Action: mediaproc.PurgeFile, Lifetime: lifetime,
		Arguments: []string{config.Root, config.Destination.Device, config.Destination.Inode, base, entry.Slot, libraryPurgeHold(run.operation, entry.Slot),
			id.Device, id.Inode, id.Size, id.Mtime, strconv.Itoa(id.Links)},
		Authorize: func(ctx context.Context) error {
			if err := ctx.Err(); err != nil {
				return err
			}
			if err := guard(); err != nil {
				return err
			}
			if err := run.journal.Verify(); err != nil {
				return err
			}
			return ctx.Err()
		},
	})
}

func projectLibraryPurge(k *api.Kernel, run *libraryPurgeRun, outcome quarantineOutcome, head *librarycleanup.Head) error {
	return run.withClaim(k, func(w *api.Writing) error {
		plan := run.plan
		var sequence any
		if head != nil {
			if err := persistQuarantineWitness(w, plan.LibraryID, *head); err != nil {
				return err
			}
			sequence = head.Sequence
		}
		for _, id := range plan.FileIDs {
			state := outcome.Result.Files[id]
			if state == "" {
				state = "unknown"
			}
			owner := run.operation
			if prior := plan.Prior[id]; prior.State == state && prior.OperationID != "" {
				owner = prior.OperationID
			}
			if err := quarantineAvailability(w, id, state, owner); err != nil {
				return err
			}
		}
		removed := 0
		for _, entry := range outcome.Result.Entries {
			if entry.Place != "removed" {
				continue
			}
			removed++
			if err := writeLibraryPurgeTombstone(w, run.operation, entry); err != nil {
				return err
			}
		}
		encoded, err := quarantineResultJSON(outcome.Result, plan.FileIDs)
		if err != nil {
			return err
		}
		if _, err := w.Exec("UPDATE media_quarantine_operations SET state=?,message=?,result=?,updated_at=? WHERE id=?",
			outcome.State, libraryPurgeMessages[outcome.State], string(encoded), w.Now(), run.operation); err != nil {
			return err
		}
		return quarantineAudit(w, run.operation, run.actor, "projected", retentionObject("state", outcome.State, "removed", removed, "sequence", sequence))
	})
}

func abandonLibraryPurge(k *api.Kernel, run *libraryPurgeRun, cause error) error {
	message := libraryPurgeMessages["not-moved"]
	var refused *api.Error
	if errors.As(cause, &refused) {
		message += " " + refused.Message
	}
	return run.withClaim(k, func(w *api.Writing) error {
		for _, id := range run.plan.FileIDs {
			prior := run.plan.Prior[id]
			if _, err := w.Exec("UPDATE media_file_availability SET state=?,operation_id=?,updated_at=? WHERE file_id=?",
				prior.State, prior.OperationID, w.Now(), id); err != nil {
				return err
			}
		}
		if _, err := w.Exec("UPDATE media_quarantine_operations SET state='not-moved',message=?,result='{}',updated_at=? WHERE id=?",
			message, w.Now(), run.operation); err != nil {
			return err
		}
		return quarantineAudit(w, run.operation, run.actor, "not-moved", retentionObject("message", message))
	})
}
