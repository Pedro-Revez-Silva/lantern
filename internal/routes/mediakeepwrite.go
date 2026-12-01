package routes

import (
	"reflect"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

type keepReceipt struct {
	Status          keepStatus `json:"status"`
	ChangeID        string     `json:"changeId"`
	AppliedRevision int64      `json:"appliedRevision"`
	Replayed        bool       `json:"replayed"`
	Superseded      bool       `json:"superseded"`
}

type keepReleasePreview struct {
	ID           string     `json:"id"`
	Digest       string     `json:"digest"`
	CreatedAt    int64      `json:"createdAt"`
	ExpiresAt    int64      `json:"expiresAt"`
	BaseRevision int64      `json:"baseRevision"`
	Status       keepStatus `json:"status"`
	Explanation  string     `json:"explanation"`
}

type keepChange struct {
	scope    keepScope
	id       string
	revision int64
	replayed bool
}

func previousKeepChange(row media.Row) keepChange {
	revision, _ := cleanupRevision(row["revision"].JS())
	return keepChange{keepScope{scanText(row, "scope"), scanText(row, "scope_id")}, scanText(row, "id"), revision, true}
}

func applyKeep(w *api.Writing, target keepSnapshot, prior, now int64, action, note string, requestID, requestDigest, previewID any) (keepChange, error) {
	change := keepChange{scope: target.target.keepScope, id: newID(), revision: prior + 1}
	encoded, err := jsjson.Marshal(target.target)
	if err != nil {
		return change, err
	}
	_, err = w.Exec(`INSERT INTO media_keep_changes(id,request_id,request_digest,scope,scope_id,action,revision,prior_revision,actor_id,actor_account_id,target,snapshot_digest,note,preview_id,at)
		VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		change.id, requestID, requestDigest, change.scope.Kind, change.scope.ID, action, change.revision, prior,
		w.Profile.ID, w.Profile.AccountID, string(encoded), target.fingerprint, note, previewID, now)
	if err != nil {
		return change, err
	}
	_, err = w.Exec(`INSERT INTO media_keep_current(scope,scope_id,kept,revision,change_id,updated_at) VALUES(?,?,?,?,?,?)
		ON CONFLICT(scope,scope_id) DO UPDATE SET kept=excluded.kept,revision=excluded.revision,change_id=excluded.change_id,updated_at=excluded.updated_at`,
		change.scope.Kind, change.scope.ID, flag(action == "keep"), change.revision, change.id, now)
	return change, err
}

func (e recordingEnv) respondKeep(r *api.Request, change keepChange, code int, err error) (api.Response, error) {
	if err != nil {
		return api.Response{}, err
	}
	status, err := e.readKeep(r, change.scope)
	if change.replayed {
		code = 200
	}
	return purgeResponse(code, keepReceipt{status, change.id, change.revision, change.replayed, status.Revision != change.revision}, err)
}

func (e recordingEnv) keepMedia(r *api.Request, body keepRequest) (api.Response, error) {
	now := r.Now()
	digest, err := cleanupDigest(body)
	if err != nil {
		return api.Response{}, err
	}
	var change keepChange
	err = r.Write(func(w *api.Writing) error {
		if err := keepAdmin(&w.Scope); err != nil {
			return err
		}
		target, err := e.keepTarget(&w.Scope, body.Scope)
		if err != nil {
			return err
		}
		previous, err := firstRow(w, "SELECT * FROM media_keep_changes WHERE request_id=?", body.RequestID)
		if err != nil {
			return err
		}
		if previous != nil {
			if previous["actor_id"].JS() != w.Profile.ID || previous["actor_account_id"].JS() != w.Profile.AccountID ||
				previous["request_digest"].JS() != digest {
				return api.Fail(409, "This protection request changed. Reload its current state.")
			}
			change = previousKeepChange(previous)
			return nil
		}
		current, err := directKeep(w, body.Scope)
		if err != nil {
			return err
		}
		if current != nil && current["revision"].JS() != float64(body.ExpectedRevision) ||
			current == nil && body.ExpectedRevision != 0 {
			return api.Fail(409, "Media protection changed. Reload before saving.")
		}
		change, err = applyKeep(w, target, body.ExpectedRevision, now, "keep", body.Note, body.RequestID, digest, nil)
		return err
	})
	return e.respondKeep(r, change, 201, err)
}

func (e recordingEnv) previewKeepRelease(r *api.Request, body keepReleaseRequest) (api.Response, error) {
	now := r.Now()
	preview := keepReleasePreview{
		ID: newID(), CreatedAt: now, ExpiresAt: now + mediaKeepReviewMS,
		BaseRevision: body.ExpectedRevision, Explanation: mediaKeepRelease,
	}
	err := r.Write(func(w *api.Writing) error {
		if err := keepAdmin(&w.Scope); err != nil {
			return err
		}
		target, err := e.keepTarget(&w.Scope, body.Scope)
		if err != nil {
			return err
		}
		state, err := mediaKeepStatus(&w.Scope, target)
		if err != nil {
			return err
		}
		if !state.Kept || state.Revision != body.ExpectedRevision {
			return api.Fail(409, "This direct protection changed or is already off. Reload its current state.")
		}
		preview.Status = state
		preview.Digest, err = cleanupDigest([]any{
			preview.ID, w.Profile.ID, w.Profile.AccountID, w.Profile.AgeLimit, body, target.fingerprint, preview.ExpiresAt,
		})
		if err != nil {
			return err
		}
		_, err = w.Exec(`INSERT INTO media_keep_previews(id,profile_id,account_id,age_limit,scope,scope_id,base_revision,snapshot_digest,digest,note,created_at,expires_at)
			VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, preview.ID, w.Profile.ID, w.Profile.AccountID, w.Profile.AgeLimit,
			body.Scope.Kind, body.Scope.ID, state.Revision, target.fingerprint, preview.Digest, body.Note, now, preview.ExpiresAt)
		return err
	})
	return purgeResponse(201, preview, err)
}

func (e recordingEnv) confirmKeepRelease(r *api.Request, id, digest string) (api.Response, error) {
	now := r.Now()
	var change keepChange
	err := r.Write(func(w *api.Writing) error {
		if err := keepAdmin(&w.Scope); err != nil {
			return err
		}
		review, err := firstRow(w, "SELECT * FROM media_keep_previews WHERE id=?", id)
		if err != nil {
			return err
		}
		if review == nil || review["profile_id"].JS() != w.Profile.ID || review["account_id"].JS() != w.Profile.AccountID {
			return api.Fail(404, mediaKeepReview404)
		}
		if review["digest"].JS() != digest {
			return api.Fail(409, "The protection review changed. Review it again.")
		}
		if !review["confirmed_at"].IsNull() {
			changed, err := firstRow(w, "SELECT * FROM media_keep_changes WHERE id=?", review["change_id"].JS())
			if err != nil {
				return err
			}
			if changed == nil {
				return api.Fail(409, "The protection receipt is unavailable. Reload its current state.")
			}
			change = previousKeepChange(changed)
			return nil
		}
		scope := keepScope{scanText(review, "scope"), scanText(review, "scope_id")}
		target, err := e.keepTarget(&w.Scope, scope)
		if err != nil {
			return err
		}
		current, err := directKeep(w, scope)
		if err != nil {
			return err
		}
		if api.Number(review["expires_at"].JS()) <= float64(now) ||
			!reflect.DeepEqual(review["age_limit"].JS(), w.Profile.AgeLimit) ||
			current["kept"].JS() != float64(1) || current["revision"].JS() != review["base_revision"].JS() ||
			target.fingerprint != review["snapshot_digest"].JS() {
			return api.Fail(409, "The target, protection or review changed. Review removal again.")
		}
		prior, ok := cleanupRevision(current["revision"].JS())
		if !ok || prior >= 9007199254740991 {
			return api.Fail(409, "The target, protection or review changed. Review removal again.")
		}
		change, err = applyKeep(w, target, prior, now, "release", scanText(review, "note"), nil, nil, id)
		if err != nil {
			return err
		}
		_, err = w.Exec("UPDATE media_keep_previews SET confirmed_at=?,change_id=? WHERE id=?", now, change.id, id)
		return err
	})
	return e.respondKeep(r, change, 200, err)
}
