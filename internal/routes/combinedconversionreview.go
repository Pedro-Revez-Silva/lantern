package routes

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/vod"
)

type conversionFormer struct {
	Title   combinedTitleRef        `json:"title"`
	Episode combinedEpisodeSnapshot `json:"episode"`
}

type conversionReviewData struct {
	Purpose string `json:"purpose"`
	combinedReviewData
	FileID           string           `json:"fileId"`
	FileRowid        int64            `json:"fileRowid"`
	Before           conversionFormer `json:"before"`
	ProvenanceDigest string           `json:"provenanceDigest"`
}

type conversionReviewState struct {
	source   conversionSource
	episodes []combinedEpisodeSnapshot
}

func (c *combinedRoutes) conversionReviewState(s *api.Scope, p combinedProposal) (conversionReviewState, error) {
	source, err := c.conversionCandidate(s, p.candidateID)
	if err != nil {
		return conversionReviewState{}, err
	}
	ids := p.episodes()
	_, episodes, err := combinedTargets(s, p.titleID, ids)
	if err != nil {
		return conversionReviewState{}, err
	}
	if err := c.conversionUnwatched(s, source, ids); err != nil {
		return conversionReviewState{}, err
	}
	return conversionReviewState{source, episodes}, nil
}

func (c *combinedRoutes) previewConversion(r *api.Request) (api.Response, error) {
	if err := combinedRate(r); err != nil {
		return api.Response{}, err
	}
	p, err := combinedReviewInput(r)
	if err != nil {
		return api.Response{}, err
	}
	now := r.Now()
	var state conversionReviewState
	if err := r.Read(func(s *api.Scope) error {
		var err error
		state, err = c.conversionReviewState(s, p)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	initial := state.source
	stagedData, err := combinedStagedData(initial.row)
	if err != nil {
		return api.Response{}, err
	}
	if digest, _ := stagedData.Get("provenanceDigest"); vod.Truthy(digest) && digest != initial.digest {
		return api.Response{}, api.Fail(409, conversionRecord)
	}
	check := func(s *api.Scope) error {
		current, err := c.conversionReviewState(s, p)
		if err != nil {
			return err
		}
		if !initial.same(current.source.combinedSource) || current.source.digest != initial.digest {
			return api.Fail(409, conversionRecord)
		}
		state = current
		return nil
	}
	claim, err := r.AcquireClaim(r.Context(), "conversion", []api.ClaimResource{initial.scope()}, check)
	if err != nil {
		return api.Response{}, err
	}
	defer claim.Release()
	probe := c.claimedProbe(r, initial.combinedSource, claim, func(s *api.Scope) (combinedSource, error) {
		err := check(s)
		return state.source.combinedSource, err
	})
	timeline, err := existingCombinedTimeline(initial.combinedSource)
	switch {
	case err != nil:
		return api.Response{}, err
	case timeline == nil:
		t, err := probe.timeline(r.Context())
		if err != nil {
			return api.Response{}, err
		}
		timeline = &t
		if err := r.Read(check); err != nil {
			return api.Response{}, err
		}
	}
	ranges, err := combinedRanges(*timeline, p.ranges, state.episodes)
	if err != nil {
		return api.Response{}, err
	}
	if err := probe.boundaries(r.Context(), *timeline, ranges); err != nil {
		return api.Response{}, err
	}
	id := randomID()
	data := conversionReviewData{
		Purpose: "conversion", FileID: initial.fileID,
		combinedReviewData: combinedReviewData{p.titleID, *timeline, combinedTimelineDigest(*timeline), p.evidence, ranges},
		FileRowid:          int64(scanInt(initial.file, "file_rowid")), ProvenanceDigest: initial.digest,
		Before: conversionFormer{combinedTitleRef{initial.former.TitleID, initial.formerName}, initial.former},
	}
	payload, err := jsjson.Marshal(data)
	if err != nil {
		return api.Response{}, err
	}
	err = r.Write(func(w *api.Writing) error {
		if err := check(&w.Scope); err != nil {
			return err
		}
		if err := claim.Check(&w.Scope); err != nil {
			return err
		}
		sourceEvidence := []any{data.FileID, data.FileRowid, data.ProvenanceDigest, data.Before}
		return saveCombinedStaging(w, id, state.source.row, "combined-conversion-v1", sourceEvidence, data.combinedReviewData, payload, now)
	})
	if err != nil {
		return api.Response{}, err
	}
	return c.conversionPreviewResponse(r, id, data, state.source)
}

type conversionAfter struct {
	TitleID   string `json:"titleId"`
	TitleName any    `json:"titleName"`
}

type conversionPreviewDetails struct {
	FileID       string                `json:"fileId"`
	Before       combinedFormerBinding `json:"before"`
	After        conversionAfter       `json:"after"`
	FormerChosen bool                  `json:"formerChosen"`
	Retained     conversionRetained    `json:"retained"`
}

type conversionPreviewDTO struct {
	combinedPreviewDTO
	Conversion conversionPreviewDetails `json:"conversion"`
}

func (c *combinedRoutes) conversionPreviewResponse(r *api.Request, id string, data conversionReviewData, source conversionSource) (api.Response, error) {
	var response conversionPreviewDTO
	err := r.Read(func(s *api.Scope) error {
		if err := combinedAdmin(s); err != nil {
			return err
		}
		row, err := stagedCombined(s, "preview", id, s.Now())
		if err != nil {
			return err
		}
		title, err := visibleCombinedTitle(s, data.TitleID)
		if err != nil {
			return err
		}
		if title == nil {
			return api.Fail(404, "Choose an existing series available to this profile.")
		}
		facts, err := c.conversionFacts(s, row, data.Timeline, source)
		if err != nil {
			return err
		}
		ranges, excluded := data.reviewedRanges()
		formerChosen := false
		for _, span := range data.Ranges {
			formerChosen = formerChosen || span.Episode.ID == data.Before.Episode.ID
		}
		response = conversionPreviewDTO{
			combinedPreviewDTO: combinedPreviewDTO{
				ID: id, Digest: row["digest"].JS(), CreatedAt: row["created_at"].JS(), ExpiresAt: row["expires_at"].JS(),
				Title: combinedTitleRef{title["id"].JS(), title["name"].JS()}, Candidate: facts, Ranges: ranges,
				Excluded: excluded, Captions: combinedCaptionCounts{facts.TextCaptions, facts.SidecarCaptions, facts.BitmapCaptions},
				Evidence: data.Evidence,
			},
			Conversion: conversionPreviewDetails{
				FileID: data.FileID, Before: source.binding(), After: conversionAfter{data.TitleID, title["name"].JS()},
				FormerChosen: formerChosen, Retained: facts.Retained,
			},
		}
		return nil
	})
	return api.Response{Status: http.StatusCreated, Body: response}, err
}

type conversionConfirmation struct {
	row  media.Row
	data conversionReviewData
}

func (c conversionConfirmation) replay() bool {
	return !c.row["confirmed_at"].IsNull()
}

func (c conversionConfirmation) scope() api.ClaimResource {
	return api.ClaimResource{Scope: "file", ID: c.data.FileID, LibraryID: scanText(c.row, "library_id"),
		Device: media.CanonicalPhysical(scanText(c.row, "device")), Inode: media.CanonicalPhysical(scanText(c.row, "inode"))}
}

func conversionConfirmationState(s *api.Scope, id, digest string) (conversionConfirmation, error) {
	if err := combinedAdmin(s); err != nil {
		return conversionConfirmation{}, err
	}
	row, err := stagedCombined(s, "preview", id, s.Now())
	if err != nil {
		var failure *api.Error
		if errors.As(err, &failure) && failure.Status == 404 {
			err = api.Fail(404, conversionGone)
		}
		return conversionConfirmation{}, err
	}
	raw, err := combinedStagedData(row)
	if err != nil {
		return conversionConfirmation{}, err
	}
	if purpose, _ := raw.Get("purpose"); purpose != "conversion" {
		return conversionConfirmation{}, api.Fail(404, conversionGone)
	}
	if !jsEqual(row["digest"], digest) {
		return conversionConfirmation{}, api.Fail(409, conversionMismatch)
	}
	state := conversionConfirmation{row: row}
	if state.replay() {
		return state, nil
	}
	if api.Number(row["expires_at"].JS()) <= float64(s.Now()) {
		return conversionConfirmation{}, api.Fail(409, "This review expired. Review the conversion again.")
	}
	text := scanText(row, "data")
	if err := json.Unmarshal([]byte(text), &state.data); err != nil {
		return conversionConfirmation{}, api.ErrUnproven
	}
	data := state.data
	canonical, err := jsjson.Marshal(data)
	if err != nil || string(canonical) != text || data.FileID == "" || len(data.Ranges) < 2 || len(data.Ranges) > 8 {
		return conversionConfirmation{}, api.ErrUnproven
	}
	timeline, err := jsjson.Marshal(data.Timeline)
	if err != nil {
		return conversionConfirmation{}, err
	}
	if _, err := vod.ReadReviewedTimeline(timeline); err != nil {
		return conversionConfirmation{}, api.ErrUnproven
	}
	return state, nil
}

func (c *combinedRoutes) confirmConversion(r *api.Request) (api.Response, error) {
	if err := combinedRate(r); err != nil {
		return api.Response{}, err
	}
	input, err := shaped(r, true, []api.Field{
		{Name: "digest", Check: api.Text(api.Matches(bindingDigest))},
		{Name: "acknowledge", Check: func(v any) (any, bool) { return v, v == true }},
	})
	if err != nil {
		return api.Response{}, err
	}
	id, digest := combinedRequestParts(r)[1], input.text("digest")
	if !bindingPreviewID.MatchString(id) {
		return api.Response{}, api.Fail(404, conversionGone)
	}
	var first conversionConfirmation
	if err := r.Read(func(s *api.Scope) error {
		var err error
		first, err = conversionConfirmationState(s, id, digest)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	if first.replay() {
		return c.conversionReceipt(r, scanText(first.row, "set_id"), true)
	}
	claim, err := r.AcquireClaim(r.Context(), "conversion", []api.ClaimResource{first.scope()}, combinedAdmin)
	if err != nil {
		return api.Response{}, err
	}
	defer claim.Release()
	var setID string
	replayed := false
	err = r.Write(func(w *api.Writing) error {
		state, err := conversionConfirmationState(&w.Scope, id, digest)
		if err != nil {
			return err
		}
		if state.replay() {
			setID, replayed = scanText(state.row, "set_id"), true
			return nil
		}
		source, err := c.verifyConversion(&w.Scope, state.row)
		if err != nil {
			return err
		}
		data := state.data
		if source.fileID != data.FileID || int64(scanInt(source.file, "file_rowid")) != data.FileRowid ||
			source.digest != data.ProvenanceDigest || source.former != data.Before.Episode ||
			source.former.TitleID != data.Before.Title.ID {
			return api.Fail(409, conversionProvenance)
		}
		ids := data.episodes()
		_, episodes, err := combinedTargets(&w.Scope, data.TitleID, ids)
		if err != nil {
			return err
		}
		for i, episode := range episodes {
			if data.Ranges[i].Episode != episode {
				return api.Fail(409, "An episode changed since this review. Review the conversion again.")
			}
		}
		if err := c.conversionUnwatched(&w.Scope, source, ids); err != nil {
			return err
		}
		if !data.validFrames() || combinedTimelineDigest(data.Timeline) != data.TimelineDigest {
			return api.Fail(409, conversionMismatch)
		}
		if first.scope() != source.scope() {
			return api.Fail(409, bindingLostSource)
		}
		if err := claim.Check(&w.Scope); err != nil {
			return err
		}
		setID, err = saveConversion(w, state, source)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return c.conversionReceipt(r, setID, replayed)
}

func saveConversion(w *api.Writing, state conversionConfirmation, source conversionSource) (string, error) {
	data := state.data
	now := w.Now()
	result, err := w.Exec(`UPDATE files SET title_id=?,episode_id=NULL
		WHERE id=? AND rowid=? AND path=? AND title_id=? AND episode_id=? AND present=1`, data.TitleID,
		source.fileID, data.FileRowid, source.path(), source.former.TitleID, source.former.ID)
	if err != nil {
		return "", err
	}
	if changed, err := result.RowsAffected(); err != nil || changed != 1 {
		return "", api.Fail(409, conversionProvenance)
	}
	eligibility, err := jsjson.Marshal(struct {
		PreviouslyCatalogued bool `json:"previouslyCatalogued"`
		Conversion           bool `json:"conversion"`
		Links                int  `json:"links"`
		EpisodesWatched      bool `json:"episodesWatched"`
		FormerEpisodeWatched bool `json:"formerEpisodeWatched"`
		Sidecars             int  `json:"sidecars"`
		ReviewedAt           any  `json:"reviewedAt"`
	}{true, true, 1, false, false, len(source.provenance.Subtitles), state.row["created_at"].JS()})
	if err != nil {
		return "", err
	}
	setID, err := saveCombinedSet(w, source.combinedSource, state.row, scanText(state.row, "library_digest"), data.combinedReviewData, eligibility, now)
	if err != nil {
		return "", err
	}
	after, err := readConversionProvenance(&w.Scope, source.fileID, source.path())
	if err != nil {
		return "", err
	}
	verified, err := unchangedConversionEvidence(source.provenance, after, data.TitleID)
	if err != nil {
		return "", err
	}
	if !verified {
		return "", api.Fail(409, conversionProvenance)
	}
	before, err := jsjson.Marshal(struct {
		Binding    combinedFormerBinding    `json:"binding"`
		Provenance conversionProvenanceRows `json:"provenance"`
	}{source.binding(), source.provenance})
	if err != nil {
		return "", err
	}
	catalogue, err := jsjson.Marshal(struct {
		Binding struct {
			TitleID   string `json:"titleId"`
			EpisodeID any    `json:"episodeId"`
		} `json:"binding"`
		File  *jsjson.Object `json:"file"`
		SetID string         `json:"setId"`
	}{Binding: struct {
		TitleID   string `json:"titleId"`
		EpisodeID any    `json:"episodeId"`
	}{data.TitleID, nil}, File: after.File, SetID: setID})
	if err != nil {
		return "", err
	}
	identity := scanIdentityOf(source.stat)
	args := []any{randomID(), setID, source.fileID, data.FileRowid, state.row["id"].JS(), state.row["digest"].JS(),
		source.former.TitleID, source.former.ID, data.TitleID, string(before), string(catalogue), source.digest}
	args = append(args, identity.args()...)
	args = append(args, w.Profile.ID, w.Profile.AccountID, now)
	if _, err := w.Exec(`INSERT INTO combined_episode_conversions
		(id,set_id,file_id,file_rowid,preview_id,review_digest,from_title_id,from_episode_id,to_title_id,before,after,
		provenance_digest,device,inode,size,mtime,actor_id,actor_account_id,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, args...); err != nil {
		return "", err
	}
	_, err = w.Exec("UPDATE combined_episode_staging SET confirmed_at=?,set_id=? WHERE id=?", now, setID, state.row["id"].JS())
	return setID, err
}

func unchangedConversionEvidence(before, after conversionProvenanceRows, titleID string) (bool, error) {
	want := jsjson.NewObject()
	jsjson.Spread(want, before.File)
	want.Set("title_id", titleID)
	want.Set("episode_id", nil)
	before.File = want
	expected, err := jsjson.Marshal(before)
	if err != nil {
		return false, err
	}
	actual, err := jsjson.Marshal(after)
	return bytes.Equal(expected, actual), err
}

func (c *combinedRoutes) conversionReceipt(r *api.Request, setID string, replayed bool) (api.Response, error) {
	var body struct {
		combinedReceipt
		ConversionID any `json:"conversionId"`
		Before       any `json:"before"`
	}
	err := r.Read(func(s *api.Scope) error {
		if err := combinedAdmin(s); err != nil {
			return err
		}
		receipt, err := c.registrationReceipt(s, setID, replayed)
		if err != nil {
			return err
		}
		record, err := firstRow(s, "SELECT id,before FROM combined_episode_conversions WHERE set_id=?", setID)
		if err != nil {
			return err
		}
		if record == nil {
			return api.Fail(404, conversionGone)
		}
		former, err := visibleConversionBinding(s, record)
		if err != nil {
			return err
		}
		body.combinedReceipt, body.ConversionID, body.Before = receipt, record["id"].JS(), former
		return nil
	})
	return api.JSON(body), err
}
