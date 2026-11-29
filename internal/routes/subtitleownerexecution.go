package routes

import (
	"context"
	"slices"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
)

const subtitleFileChanged = "The file or subtitle changed since this review. Review it again."
const subtitleReviewChanged = "This review changed. Review it again."

func (o *subtitleOwnerRoutes) ownerRow(r *api.Request, id string) (media.Row, error) {
	var row media.Row
	err := r.Read(func(s *api.Scope) error {
		if err := subtitleOwnerAdmin(s); err != nil {
			return err
		}
		var err error
		row, err = subtitleOwnedRow(s, id)
		return err
	})
	return row, err
}

func (o *subtitleOwnerRoutes) checkConfirmation(s *api.Scope, row media.Row, binding subtitleOwnerBinding) error {
	if err := subtitleOwnerAdmin(s); err != nil {
		return err
	}
	active, err := subtitlePolicyHolds(s, binding)
	if err != nil {
		return err
	}
	if !active {
		return api.Fail(409, subtitleOwnerPolicyStale)
	}
	holds, err := o.bindingHolds(s, subtitleItemFromRow(row), scanText(row, "language"), binding)
	if err != nil {
		return err
	}
	if !holds {
		return api.Fail(409, subtitleFileChanged)
	}
	return nil
}

func (o *subtitleOwnerRoutes) confirm(r *api.Request, id string) (api.Response, error) {
	input, err := shaped(r, true, []api.Field{
		{Name: "digest", Check: api.Text(api.Matches(bindingDigest))},
		{Name: "acknowledge", Check: func(value any) (any, bool) { return value, value == true }},
		{Name: "paidAcknowledge", Check: api.Boolean()},
	})
	if err != nil {
		return api.Response{}, err
	}
	if err := expireSubtitleReviews(r); err != nil {
		return api.Response{}, err
	}
	digest := input.text("digest")
	row, err := o.ownerRow(r, id)
	if err != nil {
		return api.Response{}, err
	}
	if !jsEqual(row["profile_id"], r.Profile.ID) {
		return api.Response{}, api.Fail(404, subtitleOwnerGone)
	}
	if !jsEqual(row["digest"], digest) {
		return api.Response{}, api.Fail(409, subtitleReviewChanged)
	}
	if !jsEqual(row["state"], "reviewed") {
		return o.requestResponse(r, id, 200)
	}
	if input.value("paidAcknowledge") != row["paid_allowed"].Truthy() {
		return api.Response{}, api.Fail(400, "Acknowledge the paid ceiling exactly as reviewed.")
	}
	setup, caps, _, err := o.usable(r)
	if err != nil {
		return api.Response{}, err
	}
	var binding subtitleOwnerBinding
	if err := readSubtitleStored(row, "binding", &binding); err != nil {
		return api.Response{}, err
	}
	if binding.OwnerRevision != caps.Revision {
		return api.Response{}, api.Fail(409, "The subtitle owner changed since this review. Review it again.")
	}
	err = r.Read(func(s *api.Scope) error {
		return o.checkConfirmation(s, row, binding)
	})
	if err != nil {
		return api.Response{}, err
	}
	if matches, err := o.captionStillMatches(r, binding); err != nil || !matches {
		if err != nil {
			return api.Response{}, err
		}
		return api.Response{}, api.Fail(409, "The subtitle changed since this review. Review it again.")
	}
	if binding.LockIdentity == nil {
		return api.Response{}, api.Fail(409, "This request has no recorded lifetime identity. Review it again.")
	}
	if binding.Lock != o.lockPath(setup, id) {
		return api.Response{}, api.Fail(409, "The request protection changed. Nothing was released.")
	}
	lock, err := subtitleOpenLifetime(binding.Lock, binding.LockIdentity)
	if err != nil {
		return api.Response{}, err
	}
	o.permit.RLock()
	claim, err := o.reserveSubtitleRun(r, row, id, digest, binding, lock)
	if err != nil {
		o.permit.RUnlock()
		lock.Close()
		if latest, readErr := o.ownerRow(r, id); readErr == nil && !jsEqual(latest["state"], "reviewed") {
			return o.requestResponse(r, id, 200)
		}
		return api.Response{}, err
	}
	kernel := r.Kernel()
	ctx, stop := kernel.WithCancellation(kernel.Context(), claim.Context())
	o.mu.Lock()
	o.runs[id] = subtitleOwnerRun{ctx, stop, binding}
	o.mu.Unlock()
	o.permit.RUnlock()
	response, responseErr := o.requestResponse(r, id, 202)
	if !kernel.Go(func(context.Context) {
		o.executeSubtitleRun(ctx, kernel, id, row, binding, claim, lock, stop)
	}) {
		o.forgetRun(id)
		lock.Close()
		claim.Abandon()
		stop()
	}
	return response, responseErr
}

func (o *subtitleOwnerRoutes) reserveSubtitleRun(r *api.Request, row media.Row, id, digest string, binding subtitleOwnerBinding,
	lock *mediaproc.SubtitleLifetime) (*api.Claim, error) {
	check := func(s *api.Scope) error {
		live, err := subtitleOwnedRow(s, id)
		if err != nil {
			return err
		}
		if !jsEqual(live["state"], "reviewed") || !jsEqual(live["digest"], digest) || !jsEqual(live["profile_id"], s.Profile.ID) {
			return api.Fail(409, subtitleReviewChanged)
		}
		if api.Number(live["expires_at"].JS()) <= float64(s.Now()) {
			return api.Fail(409, "This review expired. Review it again.")
		}
		if err := lock.Verify(); err != nil {
			return api.Fail(409, "The request protection changed. Nothing was released.")
		}
		return o.checkConfirmation(s, live, binding)
	}
	return r.AcquireRecordedClaim(r.Context(), "conversion", []api.ClaimResource{binding.resource(scanText(row, "file_id"))}, check,
		func(w *api.Writing, claim api.ClaimReference) error {
			latest, err := subtitleOwnedRow(&w.Scope, id)
			if err != nil {
				return err
			}
			if err := settleSubtitleProtection(w, latest, lock); err != nil {
				return err
			}
			now := w.Now()
			if _, err := w.Exec("UPDATE subtitle_owner_requests SET state='running',confirmed_at=?,claim_id=?,claim_owner=?,updated_at=? WHERE id=? AND state='reviewed'",
				now, claim.ID, claim.Owner, now, id); err != nil {
				return err
			}
			return recordSubtitleOwnerEvent(w, id, "confirmed", "running", w.Profile.ID, nil)
		})
}

func (o *subtitleOwnerRoutes) forgetRun(id string) {
	o.mu.Lock()
	delete(o.runs, id)
	o.mu.Unlock()
}

func (o *subtitleOwnerRoutes) executeSubtitleRun(ctx context.Context, kernel *api.Kernel, id string, row media.Row, binding subtitleOwnerBinding, claim *api.Claim,
	lock *mediaproc.SubtitleLifetime, stop context.CancelFunc) {
	defer o.forgetRun(id)
	defer claim.Abandon()
	defer stop()
	digest := scanText(row, "owner_digest")
	permit := func(_ mediaproc.SubtitleStep, grant func() bool) bool {
		o.permit.RLock()
		defer o.permit.RUnlock()
		if ctx.Err() != nil {
			return false
		}
		var allow bool
		err := kernel.BackgroundRead(ctx, func(b *api.Background) error {
			if err := claim.CheckBackground(b); err != nil {
				return err
			}
			live, err := firstRow(b, "SELECT * FROM subtitle_owner_requests WHERE id=?", id)
			if err != nil || !jsEqual(live["state"], "running") {
				return err
			}
			profile, found, err := b.LiveProfile(scanText(row, "profile_id"))
			if err != nil || !found {
				return err
			}
			allow = o.checkConfirmation(&b.As(profile).Scope, live, binding) == nil
			return nil
		})
		return err == nil && allow && grant()
	}
	acknowledge := struct {
		Scope bool `json:"scope"`
		Paid  bool `json:"paid"`
	}{true, row["paid_allowed"].Truthy()}
	request := subtitleOwnerWire(mediaproc.SubtitleRun, "requestId", id, "digest", digest, "acknowledge", acknowledge)
	outcome := o.call(ctx, mediaproc.SubtitleOwnerCall{Operation: mediaproc.SubtitleRun, Request: request, Lifetime: lock, Permit: permit})
	lock.Close()
	result := readSubtitleOwnerResult(outcome, id, digest, scanText(row, "language"), false)
	protection, _ := mediaproc.OpenSubtitleLifetime(binding.Lock, binding.LockIdentity)
	if protection != nil {
		defer protection.Close()
	}
	_ = kernel.BackgroundWrite(kernel.Context(), func(w *api.Background) error {
		live, err := firstRow(w, "SELECT * FROM subtitle_owner_requests WHERE id=? AND state='running'", id)
		if err != nil || live == nil {
			return err
		}
		if err := writeSubtitleRunResult(w, id, result, false); err != nil {
			return err
		}
		if err := recordSubtitleOwnerEvent(w, id, "owner_result", result.state, nil, subtitleFields("outcome", result.outcome)); err != nil {
			return err
		}
		return settleSubtitleProtection(w, live, protection)
	})
}

type subtitleRunResult struct {
	state, outcome string
	receipt        *subtitleOwnerReceipt
}

var subtitleOwnerTerminalStates = []string{"completed", "failed", "refused", "cancelled", "interrupted", "unknown"}
var subtitleOwnerEvidenceValues = []string{"sampled", "timing_only", "translated_unverified", "unverified"}
var subtitleOwnerPreStart = []string{"requests_disabled", "owner_unconfigured", "unsupported_operation", "unsupported_protocol", "malformed_request",
	"lifetime_required", "owner_catalogue_unavailable", "owner_dry_run", "request_unknown", "request_id_conflict", "paid_acknowledgement_mismatch"}

func readSubtitleOwnerResult(outcome mediaproc.SubtitleOwnerOutcome, id, digest, language string, status bool) subtitleRunResult {
	lost := subtitleRunResult{"unknown", "owner_reply_lost", nil}
	mismatch := subtitleRunResult{"unknown", "owner_identity_mismatch", nil}
	reply := outcome.Reply
	if reply == nil {
		if outcome.Sent {
			return lost
		}
		return subtitleRunResult{"refused", "owner_unavailable", nil}
	}
	exact := bindingPreviewID.MatchString(id) && bindingDigest.MatchString(digest) && subtitleValue(reply, "requestId") == id && subtitleValue(reply, "digest") == digest
	if subtitleValue(reply, "ok") != true {
		if status {
			return subtitleRunResult{"unknown", "owner_status_unavailable", nil}
		}
		code := subtitleText(reply, "refusal")
		if !subtitleOwnerCode.MatchString(code) {
			code = "owner_refused"
		}
		anonymous := subtitleValue(reply, "requestId") == nil && subtitleValue(reply, "digest") == nil
		if !exact && !(anonymous && slices.Contains(subtitleOwnerPreStart[:6], code)) {
			return mismatch
		}
		if slices.Contains(subtitleOwnerPreStart, code) {
			return subtitleRunResult{"refused", code, nil}
		}
		return lost
	}
	if !exact {
		return mismatch
	}
	state := subtitleText(reply, "state")
	receipt := subtitleObject(subtitleValue(reply, "receipt"))
	result := subtitleOwnerReceipt{PaidMicrousd: subtitleText(receipt, "paidMicrousd")}
	code := subtitleText(receipt, "outcome")
	if !slices.Contains(subtitleOwnerTerminalStates, state) || receipt == nil || !subtitleOwnerCode.MatchString(code) || !subtitleOwnerCost.MatchString(result.PaidMicrousd) {
		return lost
	}
	published, present := receipt.Get("published")
	if !present {
		return lost
	}
	if published != nil {
		evidence := subtitleText(published, "evidence")
		if state != "completed" || subtitleValue(published, "language") != language || !bindingDigest.MatchString(subtitleText(published, "sha256")) ||
			!slices.Contains(subtitleOwnerEvidenceValues, evidence) {
			return lost
		}
		result.Published = &subtitlePublished{language, evidence}
	}
	if previous := subtitleObject(subtitleValue(receipt, "previous")); previous != nil {
		retained, ok := subtitleValue(previous, "retained").(bool)
		if !ok {
			return lost
		}
		result.PreviousRetained = &retained
	}
	return subtitleRunResult{state, code, &result}
}

func writeSubtitleRunResult(w subtitleOwnerWriter, id string, result subtitleRunResult, preserveReceipt bool) error {
	var value any
	if result.receipt != nil {
		wire, err := jsjson.Marshal(result.receipt)
		if err != nil {
			return err
		}
		value = string(wire)
	}
	_, err := w.Exec(`UPDATE subtitle_owner_requests SET state=?,outcome=?,receipt=CASE WHEN ? THEN COALESCE(?,receipt) ELSE ? END,updated_at=? WHERE id=?`,
		result.state, result.outcome, preserveReceipt, value, value, w.Now(), id)
	return err
}

func (o *subtitleOwnerRoutes) cancel(r *api.Request, id string) (api.Response, error) {
	input, err := shaped(r, true, []api.Field{{Name: "digest", Check: api.Text(api.Matches(bindingDigest))}})
	if err != nil {
		return api.Response{}, err
	}
	var bestEffort bool
	var ownerDigest any
	var cancel context.CancelFunc
	o.permit.Lock()
	err = r.Write(func(w *api.Writing) error {
		if err := subtitleOwnerAdmin(&w.Scope); err != nil {
			return err
		}
		row, err := subtitleOwnedRow(&w.Scope, id)
		if err != nil {
			return err
		}
		if !jsEqual(row["profile_id"], w.Profile.ID) || !jsEqual(row["digest"], input.text("digest")) {
			return api.Fail(404, subtitleOwnerGone)
		}
		switch scanText(row, "state") {
		case "reviewed":
			_, err := w.Exec("UPDATE subtitle_owner_requests SET state='cancelled',outcome='cancelled_before_start',updated_at=? WHERE id=? AND state='reviewed'", w.Now(), id)
			if err != nil {
				return err
			}
			bestEffort, ownerDigest = true, row["owner_digest"].JS()
			return recordSubtitleOwnerEvent(w, id, "cancelled", "cancelled", w.Profile.ID, nil)
		case "running":
			o.mu.Lock()
			run, live := o.runs[id]
			o.mu.Unlock()
			if live {
				cancel = run.cancel
				return recordSubtitleOwnerEvent(w, id, "cancel_requested", "running", w.Profile.ID, nil)
			}
		}
		return api.Fail(409, "This subtitle request can no longer be cancelled.")
	})
	if err == nil && cancel != nil {
		cancel()
	}
	o.permit.Unlock()
	if err != nil {
		return api.Response{}, err
	}
	if bestEffort {
		if _, reason := o.setup(); reason == "" {
			_ = o.ownerStatusCall(r, id, ownerDigest, mediaproc.SubtitleCancel)
		}
	}
	return o.requestResponse(r, id, 200)
}

func canReconcileSubtitleRow(row media.Row) bool {
	return slices.Contains([]string{"previewing", "running", "unknown"}, scanText(row, "state"))
}

func (o *subtitleOwnerRoutes) reconcile(r *api.Request, id string) (api.Response, error) {
	input, err := shaped(r, true, []api.Field{{Name: "digest", Check: func(value any) (any, bool) {
		text, ok := value.(string)
		return text, ok && (text == "" || bindingDigest.MatchString(text))
	}}})
	if err != nil {
		return api.Response{}, err
	}
	row, err := o.ownerRow(r, id)
	if err != nil {
		return api.Response{}, err
	}
	digest := input.text("digest")
	if scanText(row, "digest") != digest {
		return api.Response{}, api.Fail(404, subtitleOwnerGone)
	}
	if o.running(id) {
		return api.Response{}, api.Fail(409, "This subtitle request is still running here.")
	}
	if !canReconcileSubtitleRow(row) && !row["held"].Truthy() {
		return api.Response{}, api.Fail(409, "Nothing needs reconciling for this request.")
	}
	setup, reason := o.setup()
	if reason != "" {
		return api.Response{}, api.Fail(503, subtitleOwnerBadConfig)
	}
	var binding subtitleOwnerBinding
	if err := readSubtitleStored(row, "binding", &binding); err != nil {
		return api.Response{}, err
	}
	var lock *mediaproc.SubtitleLifetime
	if binding.LockIdentity != nil && binding.Lock == o.lockPath(setup, id) {
		lock, _ = mediaproc.OpenSubtitleLifetime(binding.Lock, binding.LockIdentity)
	}
	if lock == nil {
		return api.Response{}, api.Fail(409, "The subtitle owner or one of its helpers is still working on this file. Try again later.")
	}
	defer lock.Close()
	var adopted *subtitleRunResult
	switch scanText(row, "state") {
	case "previewing":
		adopted = &subtitleRunResult{"refused", "owner_reply_lost", nil}
	case "running", "unknown":
		outcome := o.ownerStatusCall(r, id, row["owner_digest"].JS(), mediaproc.SubtitleStatus)
		result := readSubtitleOwnerResult(outcome, id, scanText(row, "owner_digest"), scanText(row, "language"), true)
		if result.outcome == "owner_unavailable" {
			return api.Response{}, api.Fail(503, "The subtitle owner did not answer. Try again later.")
		}
		adopted = &result
	}
	err = r.Write(func(w *api.Writing) error {
		if err := subtitleOwnerAdmin(&w.Scope); err != nil {
			return err
		}
		if err := lock.Verify(); err != nil {
			return api.Fail(409, "The request protection changed. Nothing was released.")
		}
		current, err := subtitleOwnedRow(&w.Scope, id)
		if err != nil {
			return err
		}
		if scanText(current, "digest") != digest || scanText(current, "binding") != scanText(row, "binding") {
			return api.Fail(409, "The request protection changed. Nothing was released.")
		}
		state := scanText(current, "state")
		var outcome any
		if adopted != nil {
			state, outcome = adopted.state, adopted.outcome
			if canReconcileSubtitleRow(current) {
				if err := writeSubtitleRunResult(w, id, *adopted, true); err != nil {
					return err
				}
			}
		}
		if err := settleSubtitleProtection(w, current, lock); err != nil {
			return err
		}
		return recordSubtitleOwnerEvent(w, id, "reconciled", state, w.Profile.ID, subtitleFields("outcome", outcome))
	})
	if err != nil {
		return api.Response{}, err
	}
	return o.requestResponse(r, id, 200)
}
