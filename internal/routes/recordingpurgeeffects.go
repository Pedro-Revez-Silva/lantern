package routes

import (
	"context"
	"database/sql"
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

const purgeLease = 120000

type purgeCandidate struct {
	hash     string
	owner    any
	item     any
	identity any
	bytes    int64
	staged   bool
}

type purgeRun struct {
	operation  string
	action     string
	from       *string
	recordings []string
	candidates []purgeCandidate
	archive    *recordingcleanup.Archive
	claim      *api.Claim
	policy     purgePolicyEvidence
}

type purgePlan struct {
	selection []purgeReviewSelection
	from      *string
	serial    string
	bytes     int64
	policy    purgePolicyEvidence
}

func parsePurgePlan(review media.Row, action string) (purgePlan, error) {
	out := purgePlan{serial: scanText(review, "snapshot")}
	unavailable := api.Fail(503, "This review is unavailable.")
	if action == "continue" {
		var snapshot purgeContinueSnapshot
		if err := readPurgeReviewSnapshot(out.serial, &snapshot); err != nil {
			return out, err
		}
		if snapshot.Kind != action || !fileeffects.ValidID(snapshot.From) || review["from_operation_id"].JS() != snapshot.From || snapshot.Bytes < 0 {
			return out, unavailable
		}
		out.from, out.bytes, out.policy = &snapshot.From, snapshot.Bytes, snapshot.Policy
		return out, nil
	}
	var snapshot purgeSnapshot
	if err := readPurgeReviewSnapshot(out.serial, &snapshot); err != nil {
		return out, err
	}
	if snapshot.Kind != action || len(snapshot.Recordings) == 0 || len(snapshot.Recordings) > 8 || snapshot.Bytes < 0 {
		return out, unavailable
	}
	seen := map[string]bool{}
	for _, recording := range snapshot.Recordings {
		op, ok := cleanupIdentity(recording.Operation)
		if !fileeffects.ValidID(recording.ID) || !ok || recording.Revision < 1 || seen[recording.ID] {
			return out, unavailable
		}
		seen[recording.ID] = true
		out.selection = append(out.selection, purgeReviewSelection{recording.ID, recording.Revision, op})
	}
	out.bytes, out.policy = snapshot.Bytes, snapshot.Policy
	return out, nil
}

func (c *recordingCleanup) recheckPurgePlan(s *api.Scope, plan purgePlan, claims bool) ([]string, []purgeCandidate, error) {
	refusal := api.Fail(409, "This recording, its protection, its shared media or the settings changed. Review again.")
	if plan.from != nil {
		snapshot, rows, recordings, err := c.continuationPurgeSnapshot(s, *plan.from, claims)
		if err != nil {
			return nil, nil, err
		}
		snapshot.Bytes = plan.bytes
		same, err := exactPurgeReview(snapshot, plan.serial)
		if err != nil {
			return nil, nil, err
		}
		if !same {
			return nil, nil, refusal
		}
		candidates := make([]purgeCandidate, 0, len(rows))
		for _, row := range rows {
			next := purgeCandidate{hash: scanText(row, "hash"), bytes: int64(api.Number(row["bytes"].JS()))}
			if !fileeffects.ValidHash(next.hash) {
				return nil, nil, api.Fail(503, "Recording media references are unreadable. Nothing was changed.")
			}
			if scanText(row, "outcome") == "staged" || (row["owner"].JS() != nil && row["owner"].JS() != row["operation_id"].JS() && row["item_id"].JS() != nil && row["identity"].JS() != nil) {
				next.owner, next.item, next.identity, next.staged = row["owner"].JS(), row["item_id"].JS(), row["identity"].JS(), true
			}
			candidates = append(candidates, next)
		}
		return recordings, candidates, nil
	}
	snapshot, hashes, err := c.initialPurgeSnapshot(s, plan.selection, claims)
	if err != nil {
		return nil, nil, err
	}
	snapshot.Bytes = plan.bytes
	same, err := exactPurgeReview(snapshot, plan.serial)
	if err != nil {
		return nil, nil, err
	}
	if !same {
		return nil, nil, refusal
	}
	recordings := make([]string, len(plan.selection))
	for i, item := range plan.selection {
		recordings[i] = item.ID
	}
	candidates := make([]purgeCandidate, len(hashes))
	for i, hash := range hashes {
		candidates[i].hash = hash
	}
	return recordings, candidates, nil
}

type purgeResource struct {
	Ordinal any `json:"ordinal"`
	Scope   any `json:"scope"`
	Target  any `json:"target_id"`
	Library any `json:"library_id"`
	Device  any `json:"device"`
	Inode   any `json:"inode"`
}

func purgeClaimResources(q recordingQueries, claim string) (string, error) {
	rows, err := scanRows(q, `SELECT ordinal,scope,target_id,library_id,device,inode
		FROM media_claim_resources WHERE claim_id=? ORDER BY ordinal`, claim)
	if err != nil {
		return "", err
	}
	out := make([]purgeResource, 0, len(rows))
	for _, row := range rows {
		out = append(out, purgeResource{row["ordinal"].JS(), row["scope"].JS(), row["target_id"].JS(), row["library_id"].JS(), row["device"].JS(), row["inode"].JS()})
	}
	data, err := jsjson.Marshal(out)
	return string(data), err
}

func recordPurgeClaim(op string) func(*api.Writing, api.ClaimReference) error {
	return func(w *api.Writing, ref api.ClaimReference) error {
		resources, err := purgeClaimResources(w, ref.ID)
		if err != nil {
			return err
		}
		_, err = w.Exec("INSERT INTO recording_purge_claims VALUES (?,?,?,?,?)", ref.ID, ref.Owner, op, resources, w.Now())
		return err
	}
}

type purgeWriter interface {
	recordingQueries
	Now() int64
	Exec(string, ...any) (sql.Result, error)
}

func purgeAudit(w purgeWriter, kind string, op, recording, actor, account, detail any) error {
	_, err := w.Exec("INSERT INTO recording_purge_audit VALUES (?,?,?,?,?,?,?,?)", newID(), w.Now(), kind, op, recording, actor, account, detail)
	return err
}

func reservePurge(w *api.Writing, run *purgeRun, plan purgePlan, review media.Row) error {
	at, op, reviewID := w.Now(), run.operation, scanText(review, "id")
	if _, err := w.Exec("INSERT INTO recording_purge_operations VALUES (?,?,?,?,?,?,?,?)",
		op, run.action, reviewID, run.from, w.Profile.ID, w.Profile.AccountID, review["note"].JS(), at); err != nil {
		return err
	}
	if _, err := w.Exec("INSERT INTO recording_purge_progress VALUES (?,'running',?)", op, at); err != nil {
		return err
	}
	for i, next := range run.candidates {
		if _, err := w.Exec("INSERT INTO recording_purge_assets VALUES (?,?,?,?,?,?,?,'pending',?)",
			op, i, next.hash, next.owner, next.item, next.identity, next.bytes, at); err != nil {
			return err
		}
	}
	for ordinal, id := range run.recordings {
		prior, err := purgeAvailability(w, id)
		if err != nil {
			return err
		}
		var revision any
		if run.action == "purge" {
			revision = prior.Revision + 1
			changed, err := w.Exec(`UPDATE dvr_recording_media SET state='purged',operation_id=?,revision=?,updated_at=?
				WHERE recording_id=? AND state='hidden' AND operation_id=? AND revision=?`, op, revision, at, id, plan.selection[ordinal].Operation, prior.Revision)
			if err != nil {
				return err
			}
			count, err := changed.RowsAffected()
			if err != nil {
				return err
			}
			if count != 1 {
				return api.Fail(409, "This recording changed. Review again. Nothing was changed.")
			}
		}
		if _, err := w.Exec("INSERT INTO recording_purge_operation_items VALUES (?,?,?,?,?,?,?)", op, ordinal, id, prior.State, prior.Operation, prior.Revision, revision); err != nil {
			return err
		}
		if err := purgeAudit(w, run.action+"-started", op, id, w.Profile.ID, w.Profile.AccountID, nil); err != nil {
			return err
		}
	}
	_, err := w.Exec("UPDATE recording_purge_reviews SET confirmed_at=?,operation_id=? WHERE id=? AND confirmed_at IS NULL", at, op, reviewID)
	return err
}

func (c *recordingCleanup) confirmPurge(r *api.Request, action, id, digest string) (api.Response, error) {
	if err := c.settlePurgePolicy(r); err != nil {
		return api.Response{}, err
	}
	var review media.Row
	if err := r.Read(func(s *api.Scope) error {
		var err error
		review, err = loadPurgeReview(s, action, id, digest)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	if review["confirmed_at"].JS() != nil {
		return c.purgeReceipt(r, scanText(review, "operation_id"), nil, true, true)
	}
	plan, err := parsePurgePlan(review, action)
	if err != nil {
		return api.Response{}, err
	}
	archive, err := c.openPurgeArchive(r)
	if err != nil {
		return c.purgeConfirmationRace(r, action, id, digest, err)
	}
	run := &purgeRun{operation: newID(), action: action, from: plan.from, archive: archive, policy: plan.policy}
	handoff := false
	c.setPurgeRun(run.operation, true)
	defer func() {
		if !handoff {
			if run.claim != nil {
				run.claim.Release()
			}
			archive.Close()
			c.setPurgeRun(run.operation, false)
		}
	}()
	if err := c.assertPurgeJournalsKnown(r, archive); err != nil {
		return api.Response{}, err
	}
	guard := func(s *api.Scope, claims bool) error {
		current, err := checkedPurgeReview(s, action, id, digest)
		if err != nil {
			return err
		}
		if current["snapshot"].JS() != plan.serial {
			return api.Fail(409, "This review changed. Review the current state again.")
		}
		if err := archive.Check(); err != nil {
			return orphanArchiveError(err)
		}
		run.recordings, run.candidates, err = c.recheckPurgePlan(s, plan, claims)
		return err
	}
	if err := r.Read(func(s *api.Scope) error { return guard(s, true) }); err != nil {
		return c.purgeConfirmationRace(r, action, id, digest, err)
	}
	scopes := make([]api.ClaimResource, len(run.recordings))
	for i, recording := range run.recordings {
		scopes[i] = api.RecordingScope(recording)
	}
	run.claim, err = r.AcquireRecordedClaimFor(r.Context(), "lifecycle", scopes, purgeLease,
		func(s *api.Scope) error { return guard(s, true) }, recordPurgeClaim(run.operation))
	if err != nil {
		return c.purgeConfirmationRace(r, action, id, digest, err)
	}
	err = r.Write(func(w *api.Writing) error {
		if err := run.claim.Check(&w.Scope); err != nil {
			return err
		}
		if err := guard(&w.Scope, false); err != nil {
			return err
		}
		return reservePurge(w, run, plan, review)
	})
	if err != nil {
		return c.purgeConfirmationRace(r, action, id, digest, err)
	}
	done := make(chan struct{})
	if !r.Kernel().Go(func(ctx context.Context) {
		defer close(done)
		defer c.setPurgeRun(run.operation, false)
		defer archive.Close()
		defer run.claim.Release()
		request := *r
		request.HTTP = r.HTTP.Clone(ctx)
		c.runPurge(&request, run)
	}) {
		return c.purgeReceipt(r, run.operation, nil, false, true)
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
	return c.purgeReceipt(r, run.operation, nil, false, true)
}

func (c *recordingCleanup) purgeConfirmationRace(r *api.Request, action, id, digest string, failure error) (api.Response, error) {
	var replay purgeReplay
	if errors.As(failure, &replay) {
		return c.purgeReceipt(r, replay.operation, nil, true, true)
	}
	var refused *api.Error
	if !errors.As(failure, &refused) || refused.Status != 409 {
		return api.Response{}, failure
	}
	var operation string
	_ = r.Read(func(s *api.Scope) error {
		row, err := loadPurgeReview(s, action, id, digest)
		if err == nil && row["confirmed_at"].JS() != nil {
			operation = scanText(row, "operation_id")
		}
		return err
	})
	if operation != "" {
		return c.purgeReceipt(r, operation, nil, true, true)
	}
	return api.Response{}, failure
}

var errPurgeStopped = errors.New("recording removal stopped")

func (c *recordingCleanup) checkPurgeEffect(s *api.Scope, run *purgeRun) error {
	if err := recordingAdmin(s); err != nil {
		return errPurgeStopped
	}
	row, err := purgePolicyRow(s)
	if err != nil {
		return errPurgeStopped
	}
	policy, err := c.checkPurgePolicy(s, row)
	if err != nil || policy != run.policy {
		return errPurgeStopped
	}
	restored, err := purgeRestored(s)
	if err != nil || restored {
		return errPurgeStopped
	}
	for _, recording := range run.recordings {
		_, kept, err := lifecycleRecordingKeeps(s, recording)
		if err != nil || kept {
			return errPurgeStopped
		}
	}
	if run.claim.Check(s) != nil || run.archive.Check() != nil {
		return errPurgeStopped
	}
	return nil
}

func (c *recordingCleanup) runPurge(r *api.Request, run *purgeRun) {
	err := c.applyPurge(r, run)
	_ = r.Kernel().BackgroundWrite(r.Context(), func(b *api.Background) error {
		if err != nil && !errors.Is(err, errPurgeStopped) {
			_, e := b.Exec("UPDATE recording_purge_progress SET state='interrupted',updated_at=? WHERE operation_id=? AND state='running'", b.Now(), run.operation)
			return e
		}
		return settlePurgeOperation(b, run.operation, nil, nil)
	})
}

func (c *recordingCleanup) applyPurge(r *api.Request, run *purgeRun) (result error) {
	guard := func(s *api.Scope) error { return c.checkPurgeEffect(s, run) }
	if err := r.Read(guard); err != nil {
		return errPurgeStopped
	}
	if _, err := run.archive.OpenLayout(true); err != nil {
		return err
	}
	begin := &recordingcleanup.PurgeBegin{Kind: "begin", Action: run.action, From: run.from, Recordings: run.recordings}
	journal, err := run.archive.CreateJournal(run.operation, recordingcleanup.PurgeFormat, begin, r.Now())
	if err != nil {
		return err
	}
	defer func() {
		if err := journal.Close(); err != nil {
			result = err
		}
	}()
	for start := 0; start < len(run.candidates); start += 256 {
		batch := run.candidates[start:min(start+256, len(run.candidates))]
		type sizeRecord struct {
			hash  string
			bytes int64
		}
		sizes := make([]sizeRecord, 0, len(batch))
		for _, candidate := range batch {
			if !candidate.staged {
				bytes, _ := run.archive.PublishedBytes(candidate.hash)
				sizes = append(sizes, sizeRecord{candidate.hash, bytes})
			}
		}
		if err := r.Kernel().BackgroundWrite(r.Context(), func(b *api.Background) error {
			for _, size := range sizes {
				if _, err := b.Exec("UPDATE recording_purge_assets SET bytes=? WHERE operation_id=? AND hash=? AND outcome='pending'", size.bytes, run.operation, size.hash); err != nil {
					return err
				}
			}
			return nil
		}); err != nil {
			return err
		}
	}
	for start := 0; start < len(run.candidates); start += 64 {
		if err := c.purgeBatch(r, run, journal, int64(start/64), run.candidates[start:min(start+64, len(run.candidates))]); err != nil {
			return err
		}
	}
	return nil
}

func (c *recordingCleanup) purgeBatch(r *api.Request, run *purgeRun, journal *recordingcleanup.Journal, number int64, candidates []purgeCandidate) error {
	guard := func(s *api.Scope) error { return c.checkPurgeEffect(s, run) }
	claims := make([]*api.Claim, 0, len(candidates))
	defer func() {
		for _, claim := range claims {
			claim.Release()
		}
	}()
	resources := make([]api.ClaimResource, len(candidates))
	for i, candidate := range candidates {
		resources[i] = api.AssetScope(candidate.hash)
	}
	record := recordPurgeClaim(run.operation)
	whole, err := r.AcquireRecordedClaimFor(r.Context(), "lifecycle", resources, purgeLease, guard, record)
	owned := map[string]*api.Claim{}
	if err == nil {
		claims = append(claims, whole)
		for _, candidate := range candidates {
			owned[candidate.hash] = whole
		}
	} else {
		if !api.IsClaimConflict(err) {
			return err
		}
		for i, candidate := range candidates {
			claim, err := r.AcquireRecordedClaimFor(r.Context(), "lifecycle", resources[i:i+1], purgeLease, guard, record)
			if err == nil {
				owned[candidate.hash] = claim
				claims = append(claims, claim)
				continue
			}
			if !api.IsClaimConflict(err) {
				return err
			}
			if err := setPurgeOutcome(r, run, candidate.hash, "in-use", nil, nil); err != nil {
				return err
			}
		}
	}
	if len(owned) == 0 {
		return nil
	}
	exclusive := map[string]bool{}
	err = r.Read(func(s *api.Scope) error {
		if err := guard(s); err != nil {
			return err
		}
		graph, err := purgeGraph(s, run.recordings)
		for _, hash := range graph.Exclusive {
			exclusive[hash] = true
		}
		return err
	})
	if err != nil {
		return err
	}
	items := []recordingcleanup.PurgeItem{}
	for _, candidate := range candidates {
		claim := owned[candidate.hash]
		if claim == nil {
			continue
		}
		if err := r.Read(guard); err != nil {
			return errPurgeStopped
		}
		next, outcome, err := preparePurgeCandidate(run, candidate, exclusive[candidate.hash])
		if err != nil {
			return err
		}
		if outcome != "pending" {
			if err := setPurgeOutcome(r, run, candidate.hash, outcome, nil, nil); err != nil {
				return err
			}
			continue
		}
		if next.Stage == "asset" {
			bytes, _ := run.archive.PublishedBytes(candidate.hash)
			if err := setPurgeOutcome(r, run, candidate.hash, "pending", &next.JournalItem, &bytes); err != nil {
				return err
			}
		}
		items = append(items, next)
	}
	if len(items) == 0 {
		return nil
	}
	if err := r.Read(guard); err != nil {
		return errPurgeStopped
	}
	if err := journal.Append(&recordingcleanup.PurgeIntent{Kind: "intent", Batch: number, Items: items}, r.Now()); err != nil {
		return err
	}
	for _, item := range items {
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
		outcome, err := c.purgeOne(r, run, journal, item, authorize)
		if save := setPurgeOutcome(r, run, item.Hash, outcome, nil, nil); save != nil {
			return save
		}
		if err != nil {
			return err
		}
		if outcome == "unknown" {
			return errPurgeStopped
		}
	}
	return nil
}

func preparePurgeCandidate(run *purgeRun, candidate purgeCandidate, exclusive bool) (recordingcleanup.PurgeItem, string, error) {
	next := recordingcleanup.PurgeItem{JournalItem: recordingcleanup.JournalItem{Hash: candidate.hash}, Stage: "asset"}
	if !exclusive {
		return next, "shared", nil
	}
	if candidate.staged {
		next.Stage = "staged"
		next.Owner, _ = candidate.owner.(string)
		next.Item, _ = candidate.item.(string)
		identity, _ := candidate.identity.(string)
		if readPurgeReviewSnapshot(identity, &next.Identity) != nil || !next.Valid() {
			return next, "unknown", nil
		}
		return next, "pending", nil
	}
	data, err := run.archive.InspectAsset(candidate.hash, nil)
	if err != nil {
		return next, "", err
	}
	switch data.State {
	case "missing":
		return next, "missing", nil
	case "ok":
		next.Owner, next.Item, next.Identity = run.operation, newID(), data.Identity
		if err := run.archive.PrepareItem(next.JournalItem); err != nil {
			return next, "", err
		}
		return next, "pending", nil
	default:
		return next, "unknown", nil
	}
}

func setPurgeOutcome(r *api.Request, run *purgeRun, hash, outcome string, item *recordingcleanup.JournalItem, bytes *int64) error {
	var owner, key, identity any
	if item != nil {
		data, err := jsjson.Marshal(item.Identity)
		if err != nil {
			return err
		}
		owner, key, identity = item.Owner, item.Item, string(data)
	}
	return r.Kernel().BackgroundWrite(r.Context(), func(b *api.Background) error {
		_, err := b.Exec(`UPDATE recording_purge_assets SET outcome=?,owner=COALESCE(?,owner),item_id=COALESCE(?,item_id),
			identity=COALESCE(?,identity),bytes=COALESCE(?,bytes),updated_at=? WHERE operation_id=? AND hash=?`,
			outcome, owner, key, identity, bytes, b.Now(), run.operation, hash)
		return err
	})
}

func (c *recordingCleanup) purgeOne(r *api.Request, run *purgeRun, journal *recordingcleanup.Journal, item recordingcleanup.PurgeItem, authorize func(context.Context) error) (string, error) {
	options := recordingcleanup.EffectOptions{Runner: c.purgeRunner, Helper: c.purgeHelper, Authorize: authorize}
	observe := func() string { return run.archive.ObservePurge(item, false) }
	if item.Stage == "asset" {
		report, err := run.archive.Stage(r.Context(), item.JournalItem, options)
		switch {
		case errors.Is(err, mediaproc.ErrEffectNotStarted) || report.Outcome == "refused":
			return observe(), nil
		case err != nil || report.Outcome != "moved":
			return "unknown", nil
		}
		if err := authorize(r.Context()); err != nil {
			return observe(), err
		}
	}
	report, err := run.archive.PurgeSlot(r.Context(), item.JournalItem, item.Item, options)
	switch {
	case errors.Is(err, mediaproc.ErrEffectNotStarted) || report.Outcome == "refused":
		return observe(), nil
	case err != nil || report.Outcome != "purged":
		return "unknown", nil
	}
	if err := journal.Append(&recordingcleanup.BatchReceipt{Kind: "receipt", Hash: item.Hash, Item: item.Item, Result: "removed"}, r.Now()); err != nil {
		return observe(), err
	}
	return run.archive.ObservePurge(item, true), nil
}

func settlePurgeOperation(w purgeWriter, op string, actor, account any) error {
	progress, err := purgeProgress(w, op)
	if err != nil || !slices.Contains([]string{"running", "interrupted"}, progress) {
		return err
	}
	at := w.Now()
	if _, err := w.Exec(`UPDATE recording_purge_assets SET outcome=CASE WHEN owner IS NOT NULL AND owner<>operation_id THEN 'staged'
		ELSE 'retained' END,updated_at=? WHERE operation_id=? AND outcome='pending'`, at, op); err != nil {
		return err
	}
	rows, err := purgeOperationAssets(w, op)
	if err != nil {
		return err
	}
	counts := map[string]int{}
	for _, row := range rows {
		counts[scanText(row, "outcome")]++
	}
	retained, staged := counts["retained"]+counts["in-use"], counts["staged"]
	state := "purged"
	switch {
	case counts["unknown"] > 0:
		state = "unknown"
	case staged > 0 || counts["removed"] > 0 && retained > 0:
		state = "partial"
	case counts["removed"] == 0 && retained > 0:
		state = "not-moved"
	}
	if _, err := w.Exec("UPDATE recording_purge_progress SET state=?,updated_at=? WHERE operation_id=?", state, at, op); err != nil {
		return err
	}
	row, err := purgeOperationRow(w, op)
	if err != nil {
		return err
	}
	if state == "not-moved" && scanText(row, "action") == "purge" {
		items, err := purgeOperationItems(w, op)
		if err != nil {
			return err
		}
		for _, item := range items {
			if _, err := w.Exec(`UPDATE dvr_recording_media SET state='hidden',operation_id=?,revision=revision+1,updated_at=?
				WHERE recording_id=? AND state='purged' AND operation_id=? AND revision=?`,
				item["prior_operation_id"].JS(), at, item["recording_id"].JS(), op, item["revision"].JS()); err != nil {
				return err
			}
		}
	}
	return purgeAudit(w, "settled", op, nil, actor, account, state)
}
