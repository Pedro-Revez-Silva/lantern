package routes

import (
	"encoding/json"
	"errors"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
)

type lifecycleReviewItem struct {
	ID       string `json:"recordingId"`
	Title    string `json:"title"`
	Revision int64  `json:"revision"`
}

type lifecycleItemInput struct {
	ID       string
	Revision int64
}

type lifecycleReviewInput struct {
	Operation any
	Note      string
	Items     []lifecycleItemInput
}

func parseLifecycleItems(input any, action string) (lifecycleReviewInput, error) {
	out := lifecycleReviewInput{}
	refuse := api.Fail(400, recordingCleanupFields)
	value, ok := input.(*jsjson.Object)
	if !ok {
		return out, refuse
	}
	required := 1
	if action == "recover" {
		id, ok := cleanupIdentity(cleanupField(value, "operationId"))
		if !ok {
			return out, refuse
		}
		out.Operation = id
		required++
	}
	if note, given := value.Get("note"); given {
		var ok bool
		if out.Note, ok = cleanupNote(note); !ok {
			return out, refuse
		}
		required++
	}
	items, ok := cleanupField(value, "items").([]any)
	if !ok || len(items) == 0 || len(items) > 8 || value.Len() != required {
		return out, refuse
	}
	seen := map[string]bool{}
	for _, entry := range items {
		item, ok := entry.(*jsjson.Object)
		if !ok || item.Len() != 2 {
			return out, refuse
		}
		id, valid := cleanupIdentity(cleanupField(item, "id"))
		revision, ok := cleanupRevision(cleanupField(item, "revision"))
		if !valid || !ok {
			return out, refuse
		}
		if seen[id] {
			return out, api.Fail(400, "Choose each recording only once.")
		}
		seen[id] = true
		out.Items = append(out.Items, lifecycleItemInput{id, revision})
	}
	return out, nil
}

func (c *recordingCleanup) previewLifecycleReview(r *api.Request, action string, input any) (api.Response, error) {
	parsed, err := parseLifecycleItems(input, action)
	if err != nil {
		return api.Response{}, err
	}
	if err := c.prepareLifecycle(r); err != nil {
		return api.Response{}, err
	}
	key := newID()
	err = r.Write(func(w *api.Writing) error {
		if err := recordingAdmin(&w.Scope); err != nil {
			return err
		}
		return c.writeLifecycleReview(w, key, action, parsed)
	})
	if err != nil {
		return api.Response{}, err
	}
	var result any
	err = r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		row, err := lifecycleReviewRow(s, action, key)
		if err != nil {
			return err
		}
		result, err = lifecycleReviewView(row)
		return err
	})
	return api.Response{Status: 201, Body: result}, err
}

func (c *recordingCleanup) writeLifecycleReview(w *api.Writing, key, action string, parsed lifecycleReviewInput) error {
	if err := c.checkLifecycleAction(&w.Scope, action, parsed.Operation); err != nil {
		return err
	}
	items := make([]lifecycleEvidence, 0, len(parsed.Items))
	for _, item := range parsed.Items {
		current, err := c.reviewEvidence(&w.Scope, item.ID, action, parsed.Operation, &item.Revision, true)
		if err != nil {
			return err
		}
		items = append(items, current)
	}
	if err := lifecycleReviewLimit(w); err != nil {
		return err
	}
	snapshot, err := jsjson.Marshal(items)
	if err != nil {
		return err
	}
	now := w.Now()
	digest, err := cleanupDigest(struct {
		Key       string `json:"key"`
		Action    string `json:"action"`
		Actor     string `json:"actor"`
		Account   string `json:"account"`
		Operation any    `json:"operation"`
		Snapshot  string `json:"snapshot"`
		Note      string `json:"note"`
		At        int64  `json:"at"`
	}{key, action, w.Profile.ID, w.Profile.AccountID, parsed.Operation, string(snapshot), parsed.Note, now})
	if err != nil {
		return err
	}
	_, err = w.Exec("INSERT INTO recording_lifecycle_reviews VALUES (?,?,?,?,?,?,?,?,?,?,NULL,NULL)", key, action,
		w.Profile.ID, w.Profile.AccountID, parsed.Operation, string(snapshot), digest, jsstring.WellFormed(parsed.Note), now, now+recordingCleanupReviewMs)
	return err
}

func (c *recordingCleanup) checkLifecycleAction(s *api.Scope, action string, operation any) error {
	if action == "hide" {
		reasons, err := c.lifecyclePolicyReasons(s)
		if err != nil {
			return err
		}
		if len(reasons) > 0 {
			return lifecycleRefusal(action, reasons)
		}
		return nil
	}
	own, err := lifecycleOwnHide(s, operation)
	if err != nil {
		return err
	}
	if !own {
		return api.Fail(404, "This operation is unavailable.")
	}
	return nil
}

func (c *recordingCleanup) reviewEvidence(s *api.Scope, recording, action string, operation any, revision *int64, checkClaims bool) (lifecycleEvidence, error) {
	row, err := lifecycleRecordingRow(s, recording)
	if err != nil {
		return lifecycleEvidence{}, err
	}
	availability, err := lifecycleAvailability(s, recording)
	if err != nil {
		return lifecycleEvidence{}, err
	}
	if revision != nil && availability.Revision != *revision {
		return lifecycleEvidence{}, api.Fail(409, "This recording’s media state changed. Review the current state again.")
	}
	reasons, err := c.lifecycleReasons(s, action, row, availability, operation, checkClaims)
	if err != nil {
		return lifecycleEvidence{}, err
	}
	if len(reasons) != 0 {
		return lifecycleEvidence{}, lifecycleRefusal(action, reasons)
	}
	return c.evidence(s, row, availability)
}

func lifecycleReviewRow(s *api.Scope, action, id string) (media.Row, error) {
	row, err := firstRow(s, "SELECT * FROM recording_lifecycle_reviews WHERE id=? AND action=? AND profile_id=? AND account_id=?", id, action, s.Profile.ID, s.Profile.AccountID)
	if err == nil && row == nil {
		err = api.Fail(404, "This review is unavailable.")
	}
	return row, err
}

func lifecycleReadSnapshot(row media.Row) ([]lifecycleEvidence, error) {
	serial := scanText(row, "snapshot")
	var items []lifecycleEvidence
	if err := json.Unmarshal([]byte(serial), &items); err != nil || len(items) == 0 || len(items) > 8 {
		return nil, api.ErrUnproven
	}
	seen := map[string]bool{}
	for _, item := range items {
		_, validOperation := cleanupIdentity(item.Operation)
		if !fileeffects.ValidID(item.ID) || seen[item.ID] || item.Revision < 0 ||
			(item.State != "available" && item.State != "hidden") ||
			(item.Operation != nil && !validOperation) || !fileeffects.ValidHash(item.Source) ||
			!fileeffects.ValidHash(item.Keep) || !fileeffects.ValidHash(item.Storage) {
			return nil, api.ErrUnproven
		}
		seen[item.ID] = true
	}
	canonical, err := jsjson.Marshal(items)
	if err != nil || string(canonical) != serial {
		return nil, api.ErrUnproven
	}
	return items, nil
}

func lifecycleReviewView(row media.Row) (any, error) {
	snapshot, err := lifecycleReadSnapshot(row)
	if err != nil {
		return nil, err
	}
	action := scanText(row, "action")
	explanation := lifecycleRecoveryExplanation
	if action == "hide" {
		explanation = lifecycleHideExplanation
	}
	items := make([]lifecycleReviewItem, 0, len(snapshot))
	for _, item := range snapshot {
		items = append(items, lifecycleReviewItem{item.ID, item.Title, item.Revision})
	}
	return struct {
		ID          any                   `json:"id"`
		Action      string                `json:"action"`
		Operation   any                   `json:"operationId"`
		Digest      any                   `json:"digest"`
		Expires     any                   `json:"expiresAt"`
		Items       []lifecycleReviewItem `json:"items"`
		Note        any                   `json:"note"`
		Explanation string                `json:"explanation"`
	}{row["id"].JS(), action, row["from_operation_id"].JS(), row["digest"].JS(), row["expires_at"].JS(), items, row["note"].JS(), explanation}, nil
}

func loadLifecycleReview(s *api.Scope, action, id, digest string) (media.Row, error) {
	if err := recordingAdmin(s); err != nil {
		return nil, err
	}
	row, err := lifecycleReviewRow(s, action, id)
	if err != nil {
		return nil, err
	}
	if scanText(row, "digest") != digest {
		return nil, api.Fail(409, "This review changed. Review the current state again.")
	}
	return row, nil
}

func (c *recordingCleanup) confirmLifecycleReview(r *api.Request, action, id, digest string) (api.Response, error) {
	return c.confirmLifecycleReviewWith(r, action, id, digest, nil)
}

func (c *recordingCleanup) confirmLifecycleReviewWith(r *api.Request, action, id, digest string, extra func(*api.Scope) error) (api.Response, error) {
	if err := c.prepareLifecycle(r); err != nil {
		return api.Response{}, err
	}
	var earlier, serial string
	var items []lifecycleEvidence
	if err := r.Read(func(s *api.Scope) error {
		row, err := loadLifecycleReview(s, action, id, digest)
		if err != nil {
			return err
		}
		if row["confirmed_at"].JS() != nil {
			earlier = scanText(row, "operation_id")
			return nil
		}
		serial = scanText(row, "snapshot")
		items, err = lifecycleReadSnapshot(row)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	if earlier != "" {
		return lifecycleReceipt(r, earlier, true)
	}
	fence := func(s *api.Scope, claimed bool) (media.Row, error) {
		row, err := loadLifecycleReview(s, action, id, digest)
		if err != nil {
			return nil, err
		}
		if row["confirmed_at"].JS() != nil {
			earlier = scanText(row, "operation_id")
			return nil, errLifecycleReplay
		}
		if api.Number(row["expires_at"].JS()) <= float64(s.Now()) {
			return nil, api.Fail(409, "This review expired. Review again.")
		}
		if serial != scanText(row, "snapshot") {
			return nil, api.Fail(409, "This review changed. Review the current state again.")
		}
		if extra != nil {
			if err := extra(s); err != nil {
				return nil, err
			}
		}
		from := row["from_operation_id"].JS()
		if err := c.checkLifecycleAction(s, action, from); err != nil {
			return nil, err
		}
		for _, item := range items {
			current, err := c.reviewEvidence(s, item.ID, action, from, nil, !claimed)
			if err != nil {
				return nil, err
			}
			if item != current {
				return nil, api.Fail(409, "This recording, its protection or its storage changed. Review again.")
			}
		}
		return row, nil
	}
	resources := make([]api.ClaimResource, 0, len(items))
	for _, item := range items {
		resources = append(resources, api.RecordingScope(item.ID))
	}
	claim, err := r.AcquireRecordedClaim(r.Context(), "lifecycle", resources, func(s *api.Scope) error {
		_, err := fence(s, false)
		return err
	}, func(w *api.Writing, ref api.ClaimReference) error {
		return recordLifecycleClaim(w, ref, id)
	})
	if errors.Is(err, errLifecycleReplay) && earlier != "" {
		return lifecycleReceipt(r, earlier, true)
	}
	if err != nil {
		var conflict *api.Error
		if errors.As(err, &conflict) && conflict.Status == 409 {
			replayErr := r.Read(func(s *api.Scope) error {
				row, err := loadLifecycleReview(s, action, id, digest)
				if err == nil && row["confirmed_at"].JS() != nil {
					earlier = scanText(row, "operation_id")
				}
				return err
			})
			if replayErr == nil && earlier != "" {
				return lifecycleReceipt(r, earlier, true)
			}
		}
		return api.Response{}, err
	}
	defer claim.Release()
	operation := newID()
	err = r.Write(func(w *api.Writing) error {
		if err := claim.Check(&w.Scope); err != nil {
			return err
		}
		row, err := fence(&w.Scope, true)
		if err != nil {
			return err
		}
		if err := applyLifecycleReview(w, row, items, operation); err != nil {
			return err
		}
		if err := claim.ReleaseIn(w); err != nil {
			return api.Fail(503, "Recording media protection could not be released. The change was not applied.")
		}
		return nil
	})
	if errors.Is(err, errLifecycleReplay) && earlier != "" {
		return lifecycleReceipt(r, earlier, true)
	}
	if err != nil {
		return api.Response{}, err
	}
	return lifecycleReceipt(r, operation, false)
}

func recordLifecycleClaim(w *api.Writing, ref api.ClaimReference, id string) error {
	serial, valid, err := lifecycleClaimResources(w, ref.ID)
	if err != nil {
		return err
	}
	if !valid {
		return api.Fail(503, "Recording media protection is unavailable.")
	}
	_, err = w.Exec("INSERT INTO recording_lifecycle_metadata_claims VALUES (?,?,?,?,?)", ref.ID, ref.Owner, id, serial, w.Now())
	return err
}

func applyLifecycleReview(w *api.Writing, row media.Row, items []lifecycleEvidence, operation string) error {
	action, review, from := scanText(row, "action"), row["id"].JS(), row["from_operation_id"].JS()
	now := w.Now()
	if _, err := w.Exec("INSERT INTO recording_lifecycle_operations VALUES (?,?,?,?,?,?,?,?)", operation, action, review, from,
		w.Profile.ID, w.Profile.AccountID, row["note"].JS(), now); err != nil {
		return err
	}
	state, audit := "hidden", "hidden"
	if action == "recover" {
		state, audit = "available", "recovered"
	}
	for ordinal, prior := range items {
		revision := prior.Revision + 1
		query := `INSERT INTO dvr_recording_media(recording_id,state,operation_id,revision,updated_at)
			VALUES (?,'hidden',?,?,?) ON CONFLICT(recording_id) DO UPDATE SET state='hidden',operation_id=excluded.operation_id,
			revision=excluded.revision,updated_at=excluded.updated_at WHERE dvr_recording_media.revision=? AND dvr_recording_media.state='available'`
		args := []any{prior.ID, operation, revision, now, prior.Revision}
		if action == "recover" {
			query = `UPDATE dvr_recording_media SET state='available',operation_id=?,revision=?,updated_at=?
				WHERE recording_id=? AND state='hidden' AND operation_id=? AND revision=?`
			args = []any{operation, revision, now, prior.ID, from, prior.Revision}
		}
		result, err := w.Exec(query, args...)
		if err != nil {
			return err
		}
		if changed, err := result.RowsAffected(); err != nil || changed != 1 {
			return api.Fail(409, "This recording changed. Review again. Nothing was changed.")
		}
		if _, err := w.Exec("INSERT INTO recording_lifecycle_operation_items VALUES (?,?,?,?,?,?,?,?)",
			operation, ordinal, prior.ID, prior.State, prior.Operation, prior.Revision, state, revision); err != nil {
			return err
		}
		if _, err := w.Exec("INSERT INTO recording_lifecycle_audit VALUES (?,?,?,?,?,?,?,?,?)", newID(), now, audit, operation, prior.ID,
			w.Profile.ID, w.Profile.AccountID, state, revision); err != nil {
			return err
		}
	}
	_, err := w.Exec("UPDATE recording_lifecycle_reviews SET confirmed_at=?,operation_id=? WHERE id=? AND confirmed_at IS NULL", now, operation, review)
	return err
}

type lifecycleOperationItem struct {
	ID         any    `json:"recordingId"`
	Title      string `json:"title"`
	Applied    any    `json:"applied"`
	Current    string `json:"current"`
	Superseded bool   `json:"superseded"`
}

type lifecycleOperationView struct {
	ID         any                      `json:"id"`
	Action     any                      `json:"action"`
	From       any                      `json:"fromOperationId"`
	Created    any                      `json:"createdAt"`
	Note       any                      `json:"note"`
	Items      []lifecycleOperationItem `json:"items"`
	Superseded bool                     `json:"superseded"`
}

func lifecycleOperationDTO(q recordingQueries, row media.Row) (lifecycleOperationView, error) {
	id := row["id"].JS()
	view := lifecycleOperationView{id, row["action"].JS(), row["from_operation_id"].JS(), row["created_at"].JS(), row["note"].JS(),
		[]lifecycleOperationItem{}, false}
	rows, err := scanRows(q, `SELECT i.*,r.title FROM recording_lifecycle_operation_items i JOIN dvr_recordings r ON r.id=i.recording_id
		WHERE i.operation_id=? ORDER BY i.ordinal`, id)
	if err != nil {
		return view, err
	}
	for _, item := range rows {
		current, err := lifecycleAvailability(q, scanText(item, "recording_id"))
		if err != nil {
			return view, err
		}
		superseded := current.Operation != id || current.Revision != int64(api.Number(item["revision"].JS()))
		view.Superseded = view.Superseded || superseded
		view.Items = append(view.Items, lifecycleOperationItem{item["recording_id"].JS(), cleanupText(item["title"].JS()), item["state"].JS(), current.State, superseded})
	}
	return view, nil
}

func lifecycleOperation(r *api.Request, operation string) (api.Response, error) {
	var view lifecycleOperationView
	err := r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		row, err := firstRow(s, "SELECT * FROM recording_lifecycle_operations WHERE id=?", operation)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(404, "This operation is unavailable.")
		}
		view, err = lifecycleOperationDTO(s, row)
		return err
	})
	return api.JSON(view), err
}

type lifecycleReceiptView struct {
	ReviewID  any                    `json:"reviewId"`
	Digest    any                    `json:"digest"`
	Operation lifecycleOperationView `json:"operation"`
	Replayed  bool                   `json:"replayed"`
}

func lifecycleReceipt(r *api.Request, operation string, replay bool) (api.Response, error) {
	var id, digest any
	var view lifecycleOperationView
	err := r.Read(func(s *api.Scope) error {
		row, err := firstRow(s, "SELECT * FROM recording_lifecycle_operations WHERE id=?", operation)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(503, "This receipt is unavailable.")
		}
		review, err := firstRow(s, "SELECT digest FROM recording_lifecycle_reviews WHERE id=?", row["review_id"].JS())
		if err != nil {
			return err
		}
		if review == nil {
			return api.Fail(503, "This receipt is unavailable.")
		}
		id, digest = row["review_id"].JS(), review["digest"].JS()
		view, err = lifecycleOperationDTO(s, row)
		return err
	})
	return api.JSON(lifecycleReceiptView{id, digest, view, replay}), err
}
