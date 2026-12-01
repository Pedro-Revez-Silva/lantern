package routes

import (
	"encoding/json"
	"errors"
	"regexp"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

const upgradeNoReview = "This review is unavailable. Review the upgrade again."
const upgradeNoPolicy = "This upgrade policy is unavailable."
const upgradeNoAttempt = "This upgrade attempt is unavailable."
const upgradeLostSource = "This media has a conflicting operation or changed ownership. Nothing was changed; review it again."

var upgradeDigest = regexp.MustCompile(`^[a-f0-9]{64}$`)

func saveUpgradeEvent(w *api.Writing, policy any, revision any, action string, actor any, details *jsjson.Object, now int64) error {
	raw, err := jsjson.Marshal(details)
	if err != nil {
		return err
	}
	_, err = w.Exec("INSERT INTO acquisition_upgrade_events (id,policy_id,revision,action,actor_id,details,at) VALUES (?,?,?,?,?,?,?)", randomID(), policy, revision, action, actor, string(raw), now)
	return err
}

func loadUpgradeReview(row media.Row) (upgradeReviewBody, error) {
	var saved struct {
		Body upgradeReviewBody `json:"body"`
	}
	if err := json.Unmarshal([]byte(scanText(row, "body")), &saved); err != nil {
		return saved.Body, api.Fail(409, "This review does not match. Review the upgrade again.")
	}
	if !validUpgradeBinding(saved.Body.Binding) || saved.Body.TitleID != saved.Body.Binding.TitleID ||
		saved.Body.ItemID != saved.Body.Binding.ItemID || !upgradeOptionalText(saved.Body.Continues) ||
		!upgradeOptionalText(saved.Body.EpisodeID) || saved.Body.EpisodeID != saved.Body.Binding.EpisodeID ||
		saved.Body.Revision <= 0 {
		return saved.Body, api.Fail(409, "This review does not match. Review the upgrade again.")
	}
	return saved.Body, nil
}

func upgradeOptionalText(value any) bool {
	_, ok := value.(string)
	return value == nil || ok
}

func validUpgradeBinding(b upgradeBinding) bool {
	return b.TitleID != "" && b.ItemID != "" && b.Source.FileID != "" &&
		upgradeOptionalText(b.EpisodeID) && upgradeOptionalText(b.Promotion) &&
		upgradeOptionalText(b.Source.LibraryID) && upgradeOptionalText(b.Source.SegmentID) &&
		upgradeOptionalText(b.Source.Edition) &&
		(b.Source.Kind == "file" || b.Source.Kind == "segment")
}

type upgradeReceipt struct {
	Policy      *upgradePolicyView `json:"policy"`
	Replayed    bool               `json:"replayed"`
	ConfirmedAt any                `json:"confirmedAt"`
}

func (a *upgradeRoutes) confirm(r *api.Request, id string) (api.Response, error) {
	input, err := upgradeBody(r, api.Field{Name: "digest", Check: api.Text(api.Matches(upgradeDigest))},
		api.Field{Name: "acknowledge", Check: func(v any) (any, bool) { return v, v == true }})
	if err != nil {
		return api.Response{}, err
	}
	digest, now := input.text("digest"), r.Now()
	var pending *upgradeReviewBody
	err = r.Read(func(s *api.Scope) error {
		if err := requireUpgradeAdmin(s); err != nil {
			return err
		}
		row, err := firstRow(s, `SELECT body FROM acquisition_upgrade_reviews WHERE id=? AND profile_id=? AND account_id=?
			AND digest=? AND confirmed_at IS NULL AND expires_at>?`, id, s.Profile.ID, s.Profile.AccountID, digest, now)
		if err != nil || row == nil {
			return err
		}
		body, err := loadUpgradeReview(row)
		pending = &body
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	var claim *api.Claim
	if pending != nil {
		claim, err = r.AcquireClaim(r.Context(), "conversion", []api.ClaimResource{pending.Binding.resource()}, requireUpgradeAdmin)
		if err != nil {
			var failure *api.Error
			if errors.As(err, &failure) && failure.Status == 409 {
				err = api.Fail(409, upgradeLostSource)
			}
			return api.Response{}, err
		}
		defer claim.Release()
		err = r.Read(func(s *api.Scope) error {
			if err := requireUpgradeAdmin(s); err != nil {
				return err
			}
			if err := a.acquisition.nativeScope(s, pending.TitleID); err != nil {
				return err
			}
			title, _, err := acquisitionTitle(s, pending.TitleID)
			if err != nil {
				return err
			}
			current, _, err := a.binding(s, title, pending.EpisodeID)
			if err != nil {
				return err
			}
			if change := upgradeBindingChange(pending.Binding, current); change != "" {
				return api.Fail(409, change+" Review the upgrade again.")
			}
			return nil
		})
		if err != nil {
			return api.Response{}, err
		}
	}
	var policy string
	var result upgradeReceipt
	err = r.Write(func(w *api.Writing) error {
		if err := requireUpgradeAdmin(&w.Scope); err != nil {
			return err
		}
		row, err := firstRow(w, "SELECT * FROM acquisition_upgrade_reviews WHERE id=? AND profile_id=? AND account_id=?", id, w.Profile.ID, w.Profile.AccountID)
		if err != nil {
			return err
		}
		switch {
		case row == nil:
			return api.Fail(404, upgradeNoReview)
		case row["digest"].JS() != digest:
			return api.Fail(409, "This review does not match. Review the upgrade again.")
		case !row["confirmed_at"].IsNull():
			if _, err := w.TitleRow(scanText(row, "title_id")); err != nil {
				return err
			}
			policy = scanText(row, "policy_id")
			result.Replayed, result.ConfirmedAt = true, row["confirmed_at"].JS()
			return nil
		case api.Number(row["expires_at"].JS()) <= float64(now):
			return api.Fail(409, "This review expired. Review the upgrade again.")
		case claim == nil:
			return api.Fail(409, upgradeLostSource)
		}
		if err := claim.Check(&w.Scope); err != nil {
			return err
		}
		body, err := loadUpgradeReview(row)
		if err != nil {
			return err
		}
		if pending == nil || pending.Binding.Source != body.Binding.Source {
			return api.Fail(409, upgradeLostSource)
		}
		policy, err = a.commitConfirmation(w, id, now, body)
		result.ConfirmedAt = now
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	err = r.Read(func(s *api.Scope) error {
		if err := requireUpgradeAdmin(s); err != nil {
			return err
		}
		row, err := firstRow(s, "SELECT * FROM acquisition_upgrade_policies WHERE id=?", policy)
		if err != nil {
			return err
		}
		if _, err := s.TitleRow(scanText(row, "title_id")); err != nil {
			return err
		}
		result.Policy, err = upgradePolicyDTO(s, row)
		return err
	})
	return api.JSON(result), err
}

func (a *upgradeRoutes) commitConfirmation(w *api.Writing, id string, now int64, body upgradeReviewBody) (string, error) {
	title, _, err := acquisitionTitle(&w.Scope, body.TitleID)
	if err != nil {
		return "", err
	}
	if err := a.acquisition.nativeScope(&w.Scope, body.TitleID); err != nil {
		return "", err
	}
	change, err := a.bindingChangeInDB(&w.Scope, title, body.Binding)
	if err != nil {
		return "", err
	}
	if change != "" {
		return "", api.Fail(409, change+" Review the upgrade again.")
	}
	existing, err := upgradePolicyRow(&w.Scope, body.TitleID, body.ItemID)
	if err != nil {
		return "", err
	}
	if int64(api.Number(existing["revision"].JS())) != body.Revision-1 {
		return "", api.Fail(409, "This upgrade policy changed since this review. Review it again.")
	}
	continues, err := upgradeContinuingJob(&w.Scope, existing)
	if err != nil {
		return "", err
	}
	if continues.job["id"].JS() != body.Continues {
		return "", api.Fail(409, "The earlier upgrade download changed since this review. Review it again.")
	}
	if upgradeState(continues.attempt, "dispatching") {
		return "", api.Fail(409, "An upgrade download is being submitted right now. Review again in a moment.")
	}
	policyID := scanText(existing, "id")
	if existing == nil {
		policyID = randomID()
	}
	signature, err := jsjson.Marshal([]any{policyID, body.Revision, body.Intent, body.Binding})
	if err != nil {
		return "", err
	}
	intent, err := jsjson.Marshal(body.Intent)
	if err != nil {
		return "", err
	}
	bound, err := jsjson.Marshal(upgradeBoundFacts{body.Binding, body.Facts})
	if err != nil {
		return "", err
	}
	if existing == nil {
		_, err = w.Exec(`INSERT INTO acquisition_upgrade_policies
			(id,title_id,episode_id,item_id,state,revision,review_id,actor_id,actor_account_id,intent,binding,signature,created_at,updated_at)
			VALUES (?,?,?,?,'active',?,?,?,?,?,?,?,?,?)`,
			policyID, body.TitleID, body.EpisodeID, body.ItemID, body.Revision, id, w.Profile.ID, w.Profile.AccountID, string(intent), string(bound), digestText(string(signature)), now, now)
	} else {
		_, err = w.Exec(`UPDATE acquisition_upgrade_policies SET state='active',reason='',message='',revision=?,review_id=?,actor_id=?,actor_account_id=?,
			intent=?,binding=?,signature=?,updated_at=? WHERE id=? AND revision=?`,
			body.Revision, id, w.Profile.ID, w.Profile.AccountID, string(intent), string(bound), digestText(string(signature)), now, policyID, existing["revision"].JS())
	}
	if err != nil {
		return "", err
	}
	if _, err := w.Exec("UPDATE acquisition_upgrade_attempts SET state='superseded',message='Replaced by a newer review.',updated_at=? WHERE policy_id=? AND state IN ('searching','tracking')", now, policyID); err != nil {
		return "", err
	}
	state, message := "searching", "Waiting for automation to look for a matching release."
	if continues.job != nil {
		state, message = "tracking", "Continuing to track the earlier upgrade download; nothing new was submitted."
	}
	_, err = w.Exec(`INSERT INTO acquisition_upgrade_attempts
		(id,policy_id,policy_revision,title_id,episode_id,item_id,state,job_id,release,candidate_height,provider_edition,message,created_at,updated_at)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, randomID(), policyID, body.Revision, body.TitleID, body.EpisodeID, body.ItemID, state,
		body.Continues, continues.attempt["release"].JS(), continues.attempt["candidate_height"].JS(), continues.attempt["provider_edition"].JS(), message, now, now)
	if err != nil {
		return "", err
	}
	details := jsjson.NewObject()
	details.Set("review", id)
	details.Set("intent", body.Intent)
	details.Set("facts", body.Facts)
	details.Set("continues", body.Continues)
	if err := saveUpgradeEvent(w, policyID, body.Revision, "confirmed", w.Profile.ID, details, now); err != nil {
		return "", err
	}
	_, err = w.Exec("UPDATE acquisition_upgrade_reviews SET confirmed_at=?,policy_id=?,policy_revision=? WHERE id=?", now, policyID, body.Revision, id)
	return policyID, err
}

func (a *upgradeRoutes) changePolicy(r *api.Request, id, action string) (api.Response, error) {
	now := r.Now()
	input, err := upgradeBody(r, api.Field{Name: "expectedRevision", Check: api.Integer(1, 1e9)})
	if err != nil {
		return api.Response{}, err
	}
	revision, _ := input.Get("expectedRevision")
	err = r.Write(func(w *api.Writing) error {
		if err := requireUpgradeAdmin(&w.Scope); err != nil {
			return err
		}
		row, err := firstRow(w, "SELECT * FROM acquisition_upgrade_policies WHERE id=?", id)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(404, upgradeNoPolicy)
		}
		if _, err := w.TitleRow(scanText(row, "title_id")); err != nil {
			return err
		}
		if row["revision"].JS() != revision {
			return api.Fail(409, "This upgrade policy changed. Reload and review it again.")
		}
		state, message := "disabled", "Turned off by an administrator. Downloads already made are kept."
		if action == "pause" {
			if !upgradeState(row, "active") {
				return nil
			}
			state, message = "paused", "Paused by an administrator. Review the upgrade again to resume."
		}
		if upgradeState(row, state) {
			return nil
		}
		if _, err := w.Exec("UPDATE acquisition_upgrade_policies SET state=?,reason='operator',message=?,updated_at=? WHERE id=? AND revision=?", state, message, now, id, revision); err != nil {
			return err
		}
		return saveUpgradeEvent(w, id, revision, action, w.Profile.ID, jsjson.NewObject(), now)
	})
	if err != nil {
		return api.Response{}, err
	}
	var result *upgradePolicyView
	err = r.Read(func(s *api.Scope) error {
		if err := requireUpgradeAdmin(s); err != nil {
			return err
		}
		row, err := firstRow(s, "SELECT * FROM acquisition_upgrade_policies WHERE id=?", id)
		if err != nil {
			return err
		}
		if _, err := s.TitleRow(scanText(row, "title_id")); err != nil {
			return err
		}
		result, err = upgradePolicyDTO(s, row)
		return err
	})
	return api.JSON(result), err
}

func (a *upgradeRoutes) reconcile(r *api.Request, id string) (api.Response, error) {
	if _, err := upgradeBody(r); err != nil {
		return api.Response{}, err
	}
	var jobID string
	read := func(s *api.Scope) (media.Row, error) {
		if err := requireUpgradeAdmin(s); err != nil {
			return nil, err
		}
		row, err := firstRow(s, "SELECT * FROM acquisition_upgrade_attempts WHERE id=?", id)
		if err != nil {
			return nil, err
		}
		if row == nil {
			return nil, api.Fail(404, upgradeNoAttempt)
		}
		_, err = s.TitleRow(scanText(row, "title_id"))
		return row, err
	}
	err := r.Read(func(s *api.Scope) error {
		row, err := read(s)
		if err != nil {
			return err
		}
		jobID = scanText(row, "job_id")
		if jobID == "" {
			return api.Fail(409, "This upgrade has not sent anything to a downloader.")
		}
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	access := acquisitionRequest(r)
	if err := a.acquisition.reconcile(access, jobID, true); err != nil {
		return api.Response{}, err
	}
	var out *upgradeAttemptView
	err = r.Read(func(s *api.Scope) error {
		row, err := read(s)
		if err != nil {
			return err
		}
		out, err = a.upgradeAttemptDTO(s, row)
		return err
	})
	return api.JSON(out), err
}
