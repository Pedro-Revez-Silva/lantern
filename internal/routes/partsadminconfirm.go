package routes

import (
	"net/http"
	"slices"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/vod"
)

func (p partsAdmin) routes() []api.Route {
	match := func(parts ...string) func(string) bool {
		return func(path string) bool { return slices.Equal(partsAdminPathParts(path), parts) }
	}
	reviewID := func(action string) func(string) bool {
		return func(path string) bool {
			parts := partsAdminPathParts(path)
			if action == "" {
				return len(parts) == 2 && parts[0] == "reviews"
			}
			return len(parts) == 3 && parts[0] == "reviews" && parts[2] == action
		}
	}
	return []api.Route{
		{Group: CombinedReviewGroup, Method: http.MethodGet, Path: partsAdminPath + "/*",
			Tables: partsAdminTables, Where: match(), Handle: p.candidates},
		{Group: CombinedReviewGroup, Method: http.MethodPost, Path: partsAdminPath + "/*", Where: match("inspect"), Handle: p.inspect},
		{Group: CombinedReviewGroup, Method: http.MethodPost, Path: partsAdminPath + "/*", Where: match("reviews"), Handle: p.preview},
		{Group: CombinedReviewGroup, Method: http.MethodGet, Path: partsAdminPath + "/*", Where: reviewID(""), Handle: p.reviewState},
		{Group: CombinedReviewGroup, Method: http.MethodPost, Path: partsAdminPath + "/*", Where: reviewID("confirm"), Handle: p.confirm},
		{Group: CombinedReviewGroup, Method: http.MethodPost, Path: partsAdminPath + "/*", Where: reviewID("cancel"), Handle: p.cancel},
		{Group: CombinedReviewGroup, Method: "*", Path: partsAdminPath + "/*",
			Handle: func(r *api.Request) (api.Response, error) {
				if err := partsAdminRate(r); err != nil {
					return api.Response{}, err
				}
				return api.Response{}, api.Fail(404, "Unknown joined-episode endpoint.")
			}},
	}
}

type partsAdminReceipt struct {
	partsAdminRegistration
	Replayed bool `json:"replayed"`
	ReviewID any  `json:"reviewId"`
}

func (p partsAdmin) receipt(s *api.Scope, row media.Row, replayed bool) (partsAdminReceipt, error) {
	set, err := firstRow(s, "SELECT * FROM episode_part_sets WHERE id=?", row["set_id"].JS())
	if err != nil {
		return partsAdminReceipt{}, err
	}
	if set == nil {
		return partsAdminReceipt{}, api.Fail(404, partsAdminUnavailable)
	}
	registration, err := p.registration(s, set)
	return partsAdminReceipt{registration, replayed, row["id"].JS()}, err
}

func (p partsAdmin) reviewState(r *api.Request) (api.Response, error) {
	if err := partsAdminRate(r); err != nil {
		return api.Response{}, err
	}
	id := partsAdminParts(r)[1]
	var result struct {
		State   string                               `json:"state"`
		Receipt jsjson.Optional[partsAdminReceipt]   `json:"receipt"`
		Review  jsjson.Optional[partsAdminReviewDTO] `json:"review"`
	}
	err := r.Read(func(s *api.Scope) error {
		row, err := partsOwnedReview(s, id)
		if err != nil {
			return err
		}
		switch {
		case !row["confirmed_at"].IsNull():
			receipt, err := p.receipt(s, row, true)
			if err != nil {
				return err
			}
			result.State, result.Receipt = "confirmed", jsjson.Some(receipt)
		case !row["cancelled_at"].IsNull():
			result.State = "cancelled"
		case api.Number(row["expires_at"].JS()) <= float64(s.Now()):
			result.State = "expired"
		default:
			data, err := readPartsAdminReview(row)
			if err != nil {
				return err
			}
			review, err := partsReviewDTO(s, row, data)
			if err != nil {
				return err
			}
			result.State, result.Review = "pending", jsjson.Some(review)
		}
		return nil
	})
	return api.JSON(result), err
}

func (p partsAdmin) cancel(r *api.Request) (api.Response, error) {
	if err := partsAdminRate(r); err != nil {
		return api.Response{}, err
	}
	if _, err := shaped(r, true, nil); err != nil {
		return api.Response{}, err
	}
	id := partsAdminParts(r)[1]
	now := r.Now()
	err := r.Write(func(w *api.Writing) error {
		row, err := partsOwnedReview(&w.Scope, id)
		if err != nil {
			return err
		}
		if !row["confirmed_at"].IsNull() {
			return api.Fail(409, "This review was already confirmed.")
		}
		if !row["cancelled_at"].IsNull() {
			return nil
		}
		_, err = w.Exec("UPDATE episode_part_reviews SET cancelled_at=? WHERE id=?", now, id)
		return err
	})
	return api.JSON(struct {
		OK bool `json:"ok"`
	}{true}), err
}

type partsConfirmation struct {
	row  media.Row
	data partsReviewData
}

func (c partsConfirmation) replay() bool {
	return !c.row["confirmed_at"].IsNull()
}

func partsConfirmationState(s *api.Scope, id, digest string) (partsConfirmation, error) {
	row, err := partsOwnedReview(s, id)
	if err != nil {
		return partsConfirmation{}, err
	}
	state := partsConfirmation{row: row}
	switch {
	case !jsEqual(row["digest"], digest):
		return state, api.Fail(409, partsAdminMismatch)
	case state.replay():
		title, err := visibleCombinedTitle(s, row["title_id"].JS())
		if err != nil {
			return state, err
		}
		if title == nil {
			return state, api.Fail(404, partsAdminUnavailable)
		}
		return state, nil
	case !row["cancelled_at"].IsNull():
		return state, api.Fail(409, "This review was cancelled. Review again.")
	case api.Number(row["expires_at"].JS()) <= float64(s.Now()):
		return state, api.Fail(409, "This review expired. Review again.")
	}
	state.data, err = readPartsAdminReview(row)
	return state, err
}

func (p partsAdmin) confirm(r *api.Request) (api.Response, error) {
	if err := partsAdminRate(r); err != nil {
		return api.Response{}, err
	}
	body, err := r.ReadJSON()
	if err != nil {
		return api.Response{}, err
	}
	parsed, err := api.StrictShape(body,
		api.Field{Name: "digest", Check: api.Text(api.Matches(bindingDigest))},
		api.Field{Name: "acknowledged", Check: func(v any) (any, bool) { return v, v == true }},
	)
	if err != nil {
		return api.Response{}, api.Fail(400, "Confirm that these files, this order, these tracks and the consequences are correct.")
	}
	id, digest := partsAdminParts(r)[1], (fields{parsed}).text("digest")
	var initial partsConfirmation
	err = r.Read(func(s *api.Scope) error {
		var err error
		initial, err = partsConfirmationState(s, id, digest)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if initial.replay() {
		return p.confirmResponse(r, id, true)
	}
	resources := make([]api.ClaimResource, len(initial.data.Members))
	for i, member := range initial.data.Members {
		resources[i] = member.scope()
	}
	claim, err := r.AcquireClaim(r.Context(), "conversion", resources, requirePartsAdmin)
	if err != nil {
		return api.Response{}, err
	}
	defer claim.Release()
	var replayed bool
	err = r.Write(func(w *api.Writing) error {
		current, err := partsConfirmationState(&w.Scope, id, digest)
		if err != nil {
			return err
		}
		if replayed = current.replay(); replayed {
			return nil
		}
		data := current.data
		if len(data.Members) != len(resources) {
			return api.Fail(409, partsAdminProvenance)
		}
		selected := data.selection()
		_, episode, err := partsAdminTarget(&w.Scope, selected.titleID, selected.episodeID)
		if err != nil {
			return err
		}
		if episode != data.Episode {
			return api.Fail(409, partsAdminProvenance)
		}
		members := make([]partsAdminMember, 0, len(data.Members))
		for i, row := range data.Members {
			member, err := p.member(&w.Scope, selected.titleID, selected.episodeID, row.FileID)
			if err != nil {
				return err
			}
			if member.review() != row || resources[i] != member.scope() {
				return api.Fail(409, partsAdminProvenance)
			}
			members = append(members, member)
		}
		if err := p.eligible(&w.Scope, selected.titleID, selected.episodeID, members, claim); err != nil {
			return err
		}
		timeline, err := data.timelineDigest()
		if err != nil {
			return err
		}
		if timeline != data.TimelineDigest {
			return api.Fail(409, partsAdminMismatch)
		}
		if err := claim.Check(&w.Scope); err != nil {
			return err
		}
		now := w.Now()
		if api.Number(current.row["expires_at"].JS()) <= float64(now) {
			return api.Fail(409, "This review expired. Review again.")
		}
		return savePartsSet(w, current, members, now)
	})
	if err != nil {
		return api.Response{}, err
	}
	return p.confirmResponse(r, id, replayed)
}

func (p partsAdmin) confirmResponse(r *api.Request, id string, replayed bool) (api.Response, error) {
	var receipt partsAdminReceipt
	err := r.Read(func(s *api.Scope) error {
		row, err := partsOwnedReview(s, id)
		if err != nil {
			return err
		}
		receipt, err = p.receipt(s, row, replayed)
		return err
	})
	return api.JSON(receipt), err
}

func savePartsSet(w *api.Writing, state partsConfirmation, members []partsAdminMember, now int64) error {
	data, row := state.data, state.row
	timeline, err := partsAdminJSON(data.Timeline)
	if err != nil {
		return err
	}
	mapping, err := partsAdminJSON(data.Mapping)
	if err != nil {
		return err
	}
	episode, err := partsAdminJSON(data.Episode)
	if err != nil {
		return err
	}
	setID := randomID()
	if _, err := w.Exec(`INSERT INTO episode_part_sets
		(id,title_id,episode_id,count,timeline,timeline_digest,mapping,episode_snapshot,contract,actor_id,actor_account_id,review_id,review_digest,at)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, setID, data.TitleID, data.EpisodeID, len(data.Members), string(timeline), data.TimelineDigest,
		string(mapping), string(episode), vod.PartsContract, w.Profile.ID, w.Profile.AccountID, row["id"].JS(), row["digest"].JS(), now); err != nil {
		return err
	}
	for i, m := range data.Members {
		fact, err := partsAdminJSON(data.Timeline.Members[i])
		if err != nil {
			return err
		}
		if _, err := w.Exec(`INSERT INTO episode_part_members
			(set_id,ordinal,file_id,file_rowid,library_id,library_digest,path,device,inode,size,mtime,provenance_digest,facts)
			VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, setID, i+1, m.FileID, m.FileRowid, m.LibraryID, m.LibraryDigest, m.Path,
			m.Identity.Device, m.Identity.Inode, m.Identity.Size, m.Identity.Mtime, m.ProvenanceDigest, string(fact)); err != nil {
			return err
		}
	}
	for i, m := range data.Members {
		provenance, err := readConversionProvenance(&w.Scope, m.FileID, m.Path)
		if err != nil {
			return err
		}
		digest, err := partsProvenanceDigest(provenance)
		if err != nil {
			return err
		}
		if digest != members[i].digest {
			return api.Fail(409, partsAdminProvenance)
		}
	}
	changed, err := w.Exec(`UPDATE episode_part_reviews SET confirmed_at=?,set_id=?
		WHERE id=? AND confirmed_at IS NULL AND cancelled_at IS NULL`, now, setID, row["id"].JS())
	if err != nil {
		return err
	}
	rows, err := changed.RowsAffected()
	if err != nil || rows != 1 {
		return api.Fail(409, partsAdminUnavailable)
	}
	return nil
}
