package routes

import (
	"context"
	"encoding/json"
	"errors"

	"lantern/internal/api"
	"lantern/internal/backgroundjobs"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

const upgradeReviewerLost = "The reviewing administrator no longer has acquisition rights or access to this title."

type upgradeReviewerError struct {
	revision any
}

func (e *upgradeReviewerError) Error() string {
	return upgradeReviewerLost + " New upgrade work is paused."
}
func (e *upgradeReviewerError) Unwrap() error { return api.Fail(409, e.Error()) }

func (a *upgradeRoutes) background(k *api.Kernel) backgroundjobs.Handler {
	return backgroundjobs.Handler{
		Targets: a.targets,
		CheckBeforeActor: func(b *api.Background, job backgroundjobs.Job) error {
			_, _, err := a.workPolicy(&b.As(api.Profile{}).Scope, job.Target)
			return err
		},
		OnReview: func(b *api.Background, job backgroundjobs.Job, err error) error {
			var lost *upgradeReviewerError
			if !errors.As(err, &lost) {
				return nil
			}
			return pauseUpgrade(b.As(api.Profile{}), job.Target, lost.revision, "actor", upgradeReviewerLost)
		},
		Run: func(ctx context.Context, attempt *backgroundjobs.Attempt) (backgroundjobs.Outcome, error) {
			return a.run(k, ctx, attempt)
		},
	}
}

func (a *upgradeRoutes) targets(b *api.Background, c backgroundjobs.Config) ([]backgroundjobs.Target, error) {
	rows, err := scanAll(&b.As(api.Profile{}).Scope, `SELECT id,title_id,state,signature,revision FROM acquisition_upgrade_policies WHERE id>? AND
		(state='active' OR id IN (SELECT target FROM background_jobs WHERE kind='upgrade' AND state<>'cancelled'))
		ORDER BY id LIMIT 200`, a.cursor)
	if err != nil {
		return nil, err
	}
	result := make([]backgroundjobs.Target, 0, len(rows))
	for _, row := range rows {
		id, title := scanText(row, "id"), scanText(row, "title_id")
		signature := scanText(row, "signature") + ":" + api.JSString(row["revision"].JS())
		raw, err := jsjson.Marshal([]any{c.Revision, signature})
		if err != nil {
			return nil, err
		}
		result = append(result, backgroundjobs.Target{Name: id, TitleID: &title, Signature: digestText(string(raw)), Enabled: c.Acquisition && upgradeState(row, "active")})
	}
	a.cursor = ""
	if len(result) == 200 {
		a.cursor = result[len(result)-1].Name
	}
	return result, nil
}

func (a *upgradeRoutes) workPolicy(s *api.Scope, id string) (media.Row, api.Profile, error) {
	row, err := firstRow(s, "SELECT * FROM acquisition_upgrade_policies WHERE id=?", id)
	if err != nil {
		return nil, api.Profile{}, err
	}
	if !upgradeState(row, "active") {
		return row, api.Profile{}, api.Fail(409, "This upgrade policy is no longer active.")
	}
	title := scanText(row, "title_id")
	if err := a.acquisition.nativeScope(s, title); err != nil {
		return row, api.Profile{}, err
	}
	actor, found, err := s.LiveProfile(scanText(row, "actor_id"))
	if err != nil {
		return row, actor, err
	}
	lost := &upgradeReviewerError{row["revision"].JS()}
	if !found || actor.AccountID != scanText(row, "actor_account_id") {
		return row, actor, lost
	}
	scope := s.As(actor)
	if err := requireUpgradeAdmin(scope); err != nil {
		var refusal *api.Error
		if errors.As(err, &refusal) {
			return row, actor, lost
		}
		return row, actor, err
	}
	if _, err := scope.TitleRow(title); err != nil {
		var refusal *api.Error
		if errors.As(err, &refusal) {
			return row, actor, lost
		}
		return row, actor, err
	}
	return row, actor, nil
}

type upgradeRun struct {
	routes  *upgradeRoutes
	access  acquisitionAccess
	kernel  *api.Kernel
	lease   *backgroundjobs.Attempt
	policy  media.Row
	bound   upgradeBoundFacts
	context upgradeContext
}

func (a *upgradeRoutes) run(k *api.Kernel, ctx context.Context, lease *backgroundjobs.Attempt) (backgroundjobs.Outcome, error) {
	run := upgradeRun{routes: a, kernel: k, lease: lease}
	var change string
	err := k.BackgroundRead(ctx, func(b *api.Background) error {
		if err := lease.CheckIn(b); err != nil {
			return err
		}
		policy, actor, err := a.workPolicy(&b.As(api.Profile{}).Scope, lease.Target)
		if err != nil {
			return err
		}
		run.policy = policy
		if err := json.Unmarshal([]byte(scanText(policy, "binding")), &run.bound); err != nil || !validUpgradeBinding(run.bound.upgradeBinding) ||
			run.bound.TitleID != scanText(policy, "title_id") || run.bound.ItemID != scanText(policy, "item_id") ||
			run.bound.EpisodeID != policy["episode_id"].JS() {
			return api.Fail(409, "The reviewed upgrade binding is unavailable. Review the upgrade again.")
		}
		var intent upgradeIntent
		raw, err := jsjson.Parse(scanText(policy, "intent"))
		if err != nil {
			return api.Fail(409, "The reviewed upgrade intent is unavailable. Review the upgrade again.")
		}
		parsed, valid := parseUpgradeIntent(raw)
		if !valid || decodeUpgradeJSON(parsed, &intent) != nil {
			return api.Fail(409, "The reviewed upgrade intent is unavailable. Review the upgrade again.")
		}
		s := &b.As(actor).Scope
		title, original, err := acquisitionTitle(s, run.bound.TitleID)
		if err != nil {
			return err
		}
		episode, err := upgradeEpisode(s, title, run.bound.EpisodeID)
		if err != nil {
			if run.bound.EpisodeID != nil {
				return api.Fail(409, "This episode is no longer part of the series.")
			}
			return err
		}
		edition, _ := run.bound.Source.Edition.(string)
		run.context = upgradeContext{title: title, episode: episode, original: original, intent: intent, facts: run.bound.Facts, edition: edition}
		change = run.liveChange(s, title)
		return nil
	})
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	run.access = run.upgradeAccess(ctx)
	if change != "" {
		return run.pause("changed", change)
	}
	var record media.Row
	err = run.access.write(func(w *api.Writing) error {
		now := w.Now()
		if _, err := w.Exec(`INSERT OR IGNORE INTO acquisition_upgrade_attempts
			(id,policy_id,policy_revision,title_id,episode_id,item_id,state,message,created_at,updated_at)
			VALUES (?,?,?,?,?,?,'searching','Looking for a matching release.',?,?)`, randomID(), run.policy["id"].JS(), run.policy["revision"].JS(),
			run.bound.TitleID, run.bound.EpisodeID, run.bound.ItemID, now, now); err != nil {
			return err
		}
		var err error
		record, err = firstRow(w, "SELECT * FROM acquisition_upgrade_attempts WHERE policy_id=? AND policy_revision=?", run.policy["id"].JS(), run.policy["revision"].JS())
		if err != nil || !upgradeState(record, "dispatching") {
			return err
		}
		if _, err = w.Exec("UPDATE acquisition_upgrade_attempts SET state='tracking',message='Reconciling an interrupted submission by its full hash.',updated_at=? WHERE id=? AND state='dispatching'", now, record["id"].JS()); err != nil {
			return err
		}
		record, err = firstRow(w, "SELECT * FROM acquisition_upgrade_attempts WHERE id=?", record["id"].JS())
		return err
	})
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	switch scanText(record, "state") {
	case "promoted":
		return acquisitionOutcome("completed", "This upgrade is complete."), nil
	case "refused", "failed", "superseded":
		return acquisitionOutcome("review", scanText(record, "message")+" Review the upgrade again to try another release."), nil
	case "tracking":
		return run.track(record)
	default:
		return run.search(record)
	}
}

func (r *upgradeRun) liveChange(s *api.Scope, title media.Row) string {
	now, _, err := r.routes.binding(s, title, r.bound.EpisodeID)
	var refusal *api.Error
	if errors.As(err, &refusal) {
		return refusal.Message
	}
	if err != nil {
		return "The current version is unavailable."
	}
	return upgradeBindingChange(r.bound.upgradeBinding, now)
}

func (r *upgradeRun) workScope(b *api.Background, checkBinding bool) (*api.Writing, error) {
	row, actor, err := r.routes.workPolicy(&b.As(api.Profile{}).Scope, r.lease.Target)
	if err != nil {
		return nil, err
	}
	if row["revision"].JS() != r.policy["revision"].JS() {
		return nil, api.Fail(409, "This upgrade policy changed or was paused. Nothing further was submitted.")
	}
	w := b.As(actor)
	if checkBinding {
		title, _, err := acquisitionTitle(&w.Scope, r.bound.TitleID)
		if err != nil {
			return nil, err
		}
		change, err := r.routes.bindingChangeInDB(&w.Scope, title, r.bound.upgradeBinding)
		if err != nil {
			return nil, err
		}
		if change != "" {
			return nil, api.Fail(409, change+" Nothing further was submitted.")
		}
	}
	return w, nil
}

func (r *upgradeRun) upgradeAccess(ctx context.Context) acquisitionAccess {
	access := acquisitionAccess{ctx: ctx, kernel: r.kernel, background: true}
	access.read = func(fn func(*api.Scope) error) error {
		return r.kernel.BackgroundRead(ctx, func(b *api.Background) error {
			if err := r.lease.CheckIn(b); err != nil {
				return err
			}
			w, err := r.workScope(b, true)
			if err != nil {
				return err
			}
			return fn(&w.Scope)
		})
	}
	access.readAfterImport = func(fn func(*api.Scope) error) error {
		return r.kernel.BackgroundRead(ctx, func(b *api.Background) error {
			actor, found, err := b.LiveProfile(scanText(r.policy, "actor_id"))
			if err != nil {
				return err
			}
			if !found || actor.AccountID != scanText(r.policy, "actor_account_id") {
				return api.Fail(403, upgradeReviewerLost)
			}
			s := &b.As(actor).Scope
			if err := requireUpgradeAdmin(s); err != nil {
				return err
			}
			return fn(s)
		})
	}
	access.write = func(fn func(*api.Writing) error) error {
		return r.lease.Write(ctx, func(b *api.Background) error {
			w, err := r.workScope(b, true)
			if err != nil {
				return err
			}
			return fn(w)
		})
	}
	access.claim = func(ctx context.Context, kind string, resources []api.ClaimResource, check func(*api.Scope) error) (*api.Claim, error) {
		return r.kernel.AcquireBackgroundClaim(ctx, kind, resources, func(b *api.Background) error {
			if err := r.lease.CheckIn(b); err != nil {
				return err
			}
			w, err := r.workScope(b, true)
			if err != nil {
				return err
			}
			return check(&w.Scope)
		})
	}
	return access
}

func (r *upgradeRun) fresh() error {
	return r.access.read(func(*api.Scope) error { return nil })
}

func pauseUpgrade(w *api.Writing, id, revision any, reason, message string) error {
	now := w.Now()
	result, err := w.Exec("UPDATE acquisition_upgrade_policies SET state='paused',reason=?,message=?,updated_at=? WHERE id=? AND revision=? AND state='active'",
		reason, message+" New upgrade work is paused; review the upgrade again to resume.", now, id, revision)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil || n == 0 {
		return err
	}
	details := jsjson.NewObject()
	details.Set("reason", reason)
	details.Set("message", message)
	return saveUpgradeEvent(w, id, revision, "paused", nil, details, now)
}

func (r *upgradeRun) pause(reason, message string) (backgroundjobs.Outcome, error) {
	err := r.lease.Write(r.access.ctx, func(b *api.Background) error {
		return pauseUpgrade(b.As(api.Profile{}), r.policy["id"].JS(), r.policy["revision"].JS(), reason, message)
	})
	return acquisitionOutcome("review", message+" New upgrade work is paused; existing media and downloads were left intact."), err
}

func (r *upgradeRun) attemptMessage(record media.Row, message string) error {
	return r.access.write(func(w *api.Writing) error {
		_, err := w.Exec("UPDATE acquisition_upgrade_attempts SET message=?,updated_at=? WHERE id=?", message, w.Now(), record["id"].JS())
		return err
	})
}
