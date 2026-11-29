package routes

import (
	"errors"
	"net/http"
	"slices"
	"strconv"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/store"
)

const CombinedReviewGroup = "combined-review"

var combinedReviewTables = []store.Table{
	{Name: "combined_episode_conversions", Columns: []string{"id", "set_id", "file_id", "file_rowid", "preview_id", "review_digest", "from_title_id", "from_episode_id", "to_title_id", "before", "after", "provenance_digest", "device", "inode", "size", "mtime", "actor_id", "actor_account_id", "at"}},
	{Name: "combined_episode_sets", Columns: []string{"contract", "actor_account_id", "preview_id", "eligibility", "timeline_digest"}},
	{Name: "episode_file_segments", Columns: []string{"title_id", "requested_start", "requested_end", "episode_snapshot"}},
	{Name: "combined_episode_staging", Columns: []string{"digest", "set_id"}},
	{Name: "progress", Columns: []string{"item_id"}},
	{Name: "viewing_sessions", Columns: []string{"item_id"}},
	{Name: "episode_segment_progress", Columns: []string{"item_id"}},
}

func (c *combinedRoutes) reviewRoutes(withheld string) []api.Route {
	return []api.Route{
		{Group: CombinedReviewGroup, Method: http.MethodPost, Path: combinedPath + "/*", Tables: combinedReviewTables,
			Where:    func(path string) bool { return slices.Equal(combinedPathParts(path), []string{"previews"}) },
			Withheld: withheld, NotReady: "reviewed range registration requires an explicit playback cutover",
			StartupOnly: true, Start: c.reviewReady, Handle: c.previewRanges},
		{Group: CombinedReviewGroup, Method: http.MethodPost, Path: combinedPath + "/*",
			Where: func(path string) bool {
				parts := combinedPathParts(path)
				return len(parts) == 3 && parts[0] == "previews" && parts[2] == "confirm"
			},
			Handle: c.confirmRanges},
		{Group: CombinedReviewGroup, Method: http.MethodGet, Path: combinedPath + "/*",
			Where: conversionInspectMatch, Handle: c.inspectConversion},
		{Group: CombinedReviewGroup, Method: http.MethodPost, Path: combinedPath + "/*",
			Where:  func(path string) bool { return slices.Equal(combinedPathParts(path), []string{"conversions"}) },
			Handle: c.previewConversion},
		{Group: CombinedReviewGroup, Method: http.MethodPost, Path: combinedPath + "/*",
			Where: func(path string) bool {
				parts := combinedPathParts(path)
				return len(parts) == 3 && parts[0] == "conversions" && parts[2] == "confirm"
			},
			Handle: c.confirmConversion},
		{Group: CombinedReviewGroup, Method: "*", Path: combinedPath + "/*",
			Handle: func(r *api.Request) (api.Response, error) {
				if err := combinedRate(r); err != nil {
					return api.Response{}, err
				}
				return api.Response{}, api.Fail(404, "Unknown combined episode endpoint.")
			}},
	}
}

func (c *combinedRoutes) reviewReady(*api.Kernel) string {
	if c.vod == nil || c.vod.runner == nil || c.runner == nil {
		return "native VOD and file record routes must start before combined review"
	}
	return ""
}

type combinedConfirmation struct {
	row  media.Row
	data combinedReviewData
}

func (p combinedConfirmation) path() string { return scanText(p.row, "path") }

func (p combinedConfirmation) replay() bool { return !p.row["confirmed_at"].IsNull() }

func (p combinedConfirmation) scope() api.ClaimResource {
	fileID := "file-" + digestText(p.path())[:24]
	return api.ClaimResource{Scope: "file", ID: fileID, LibraryID: scanText(p.row, "library_id"),
		Device: media.CanonicalPhysical(scanText(p.row, "device")), Inode: media.CanonicalPhysical(scanText(p.row, "inode"))}
}

func combinedConfirmationState(s *api.Scope, id, digest string) (combinedConfirmation, error) {
	if err := combinedAdmin(s); err != nil {
		return combinedConfirmation{}, err
	}
	row, err := stagedCombined(s, "preview", id, s.Now())
	if err != nil {
		var failure *api.Error
		if errors.As(err, &failure) && failure.Status == 404 {
			err = api.Fail(404, combinedReviewGone)
		}
		return combinedConfirmation{}, err
	}
	data, err := combinedStagedData(row)
	if err != nil {
		return combinedConfirmation{}, err
	}
	if purpose, _ := data.Get("purpose"); purpose == "conversion" {
		return combinedConfirmation{}, api.Fail(404, combinedReviewGone)
	}
	if !jsEqual(row["digest"], digest) {
		return combinedConfirmation{}, api.Fail(409, combinedReviewWrong)
	}
	state := combinedConfirmation{row: row}
	if state.replay() {
		return state, nil
	}
	if api.Number(row["expires_at"].JS()) <= float64(s.Now()) {
		return combinedConfirmation{}, api.Fail(409, "This review expired. Review the ranges again.")
	}
	state.data, err = readCombinedReview(row)
	return state, err
}

func (c *combinedRoutes) confirmRanges(r *api.Request) (api.Response, error) {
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
		return api.Response{}, api.Fail(404, combinedReviewGone)
	}
	var first combinedConfirmation
	err = r.Read(func(s *api.Scope) error {
		var err error
		first, err = combinedConfirmationState(s, id, digest)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if first.replay() {
		return c.combinedRegistrationReceipt(r, scanText(first.row, "set_id"), true)
	}
	claim, err := r.AcquireClaim(r.Context(), "conversion", []api.ClaimResource{first.scope()}, func(s *api.Scope) error {
		return combinedAdmin(s)
	})
	if err != nil {
		return api.Response{}, err
	}
	defer claim.Release()
	var setID string
	replayed := false
	err = r.Write(func(w *api.Writing) error {
		current, err := combinedConfirmationState(&w.Scope, id, digest)
		if err != nil {
			return err
		}
		if current.replay() {
			setID, replayed = scanText(current.row, "set_id"), true
			return nil
		}
		source, err := c.verifyCandidate(&w.Scope, current.row)
		if err != nil {
			return err
		}
		ids := current.data.episodes()
		_, episodes, err := combinedTargets(&w.Scope, current.data.TitleID, ids)
		if err != nil {
			return err
		}
		for i, episode := range episodes {
			if current.data.Ranges[i].Episode != episode {
				return api.Fail(409, combinedReviewStale)
			}
		}
		if err := c.checkTargetsUnwatched(&w.Scope, ids, current.path()); err != nil {
			return err
		}
		if !current.data.validFrames() || combinedTimelineDigest(current.data.Timeline) != current.data.TimelineDigest {
			return api.Fail(409, combinedReviewWrong)
		}
		if first.scope() != source.scope() {
			return api.Fail(409, bindingLostSource)
		}
		if err := claim.Check(&w.Scope); err != nil {
			return err
		}
		sidecars, err := c.sidecars(&w.Scope, source.path(), source.library)
		if err != nil {
			return err
		}
		setID, err = saveCombinedRegistration(w, source, current, sidecars)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return c.combinedRegistrationReceipt(r, setID, replayed)
}

func (data combinedReviewData) validFrames() bool {
	last := 0
	for _, span := range data.Ranges {
		if span.First < last || span.End <= span.First || span.End > data.Timeline.Video.Frames {
			return false
		}
		last = span.End
	}
	return true
}

func saveCombinedRegistration(w *api.Writing, source combinedSource, review combinedConfirmation, sidecars []scanSidecar) (string, error) {
	data, timeline := review.data, review.data.Timeline
	fileID := source.scope().ID
	existing, err := firstRow(w, "SELECT 1 FROM files WHERE id=?", fileID)
	if err != nil {
		return "", err
	}
	if existing != nil {
		return "", api.Fail(409, combinedCatalogued)
	}
	mime := scanMIME[scanExtension(source.path())]
	if mime == "" {
		mime = "video/mp4"
	}
	if _, err := w.Exec(`INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution,present,source,library_id)
		VALUES (?,?,NULL,?,?,?,?,1,'library',?)`,
		fileID, data.TitleID, source.path(), mime, timeline.Duration, strconv.Itoa(timeline.Video.Height)+"p", source.library.ID); err != nil {
		return "", err
	}
	now := w.Now()
	eligibility, err := jsjson.Marshal(struct {
		PreviouslyCatalogued bool `json:"previouslyCatalogued"`
		Links                int  `json:"links"`
		EpisodesWatched      bool `json:"episodesWatched"`
		Sidecars             int  `json:"sidecars"`
		ReviewedAt           any  `json:"reviewedAt"`
	}{false, 1, false, len(sidecars), review.row["created_at"].JS()})
	if err != nil {
		return "", err
	}
	setID, err := saveCombinedSet(w, source, review.row, scanText(review.row, "library_digest"), data, eligibility, now)
	if err != nil {
		return "", err
	}
	for _, subtitle := range sidecars {
		id := digestText(fileID + ":" + subtitle.path)[:32]
		if _, err := w.Exec("INSERT INTO subtitles VALUES (?,?,?,?,?)", id, fileID, subtitle.path, subtitle.language, subtitle.label); err != nil {
			return "", err
		}
	}
	_, err = w.Exec("UPDATE combined_episode_staging SET confirmed_at=?,set_id=? WHERE id=?", now, setID, review.row["id"].JS())
	return setID, err
}

func saveCombinedSet(w *api.Writing, source combinedSource, stage media.Row, libraryDigest string, data combinedReviewData, eligibility []byte, now int64) (string, error) {
	fileID := source.scope().ID
	setID := randomID()
	timeline := data.Timeline
	timelineJSON, err := jsjson.Marshal(timeline)
	if err != nil {
		return "", err
	}
	identity := scanIdentityOf(source.stat)
	args := []any{setID, fileID, data.TitleID, source.library.ID, libraryDigest, source.path()}
	args = append(args, identity.args()...)
	args = append(args, string(timelineJSON), data.TimelineDigest, 1, w.Profile.ID, w.Profile.AccountID,
		stage["id"].JS(), data.Evidence, string(eligibility), now)
	if _, err := w.Exec(`INSERT INTO combined_episode_sets
		(id,file_id,title_id,library_id,library_digest,path,device,inode,size,mtime,timeline,timeline_digest,
		contract,actor_id,actor_account_id,preview_id,evidence,eligibility,at)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, args...); err != nil {
		return "", err
	}
	for i, span := range data.Ranges {
		snapshot, err := jsjson.Marshal(span.Episode)
		if err != nil {
			return "", err
		}
		if _, err := w.Exec(`INSERT INTO episode_file_segments
			(id,set_id,ordinal,title_id,episode_id,first_frame,end_frame,requested_start,requested_end,episode_snapshot)
			VALUES (?,?,?,?,?,?,?,?,?,?)`, randomID(), setID, i+1, data.TitleID, span.Episode.ID, span.First, span.End,
			span.Requested.Start, span.Requested.End, string(snapshot)); err != nil {
			return "", err
		}
	}
	return setID, nil
}

type combinedReceiptSegment struct {
	ID        any `json:"segmentId"`
	Ordinal   any `json:"ordinal"`
	EpisodeID any `json:"episodeId"`
}

type combinedReceipt struct {
	SetID     any                      `json:"setId"`
	FileID    any                      `json:"fileId"`
	Replayed  bool                     `json:"replayed"`
	At        any                      `json:"at"`
	Title     combinedTitleRef         `json:"title"`
	Segments  []combinedReceiptSegment `json:"segments"`
	Available bool                     `json:"available"`
}

func (c *combinedRoutes) combinedRegistrationReceipt(r *api.Request, setID string, replayed bool) (api.Response, error) {
	var receipt combinedReceipt
	err := r.Read(func(s *api.Scope) error {
		if err := combinedAdmin(s); err != nil {
			return err
		}
		var err error
		receipt, err = c.registrationReceipt(s, setID, replayed)
		return err
	})
	return api.JSON(receipt), err
}

func (c *combinedRoutes) registrationReceipt(s *api.Scope, setID string, replayed bool) (combinedReceipt, error) {
	set, err := firstRow(s, "SELECT * FROM combined_episode_sets WHERE id=?", setID)
	if err != nil {
		return combinedReceipt{}, err
	}
	if set == nil {
		return combinedReceipt{}, api.Fail(404, "This review is unavailable.")
	}
	title, err := visibleCombinedTitle(s, set["title_id"].JS())
	if err != nil {
		return combinedReceipt{}, err
	}
	if title == nil {
		return combinedReceipt{}, api.Fail(404, "This review is unavailable.")
	}
	unavailable, err := media.NewPointResolver(c.media, s).RangeUnavailability(set)
	if err != nil {
		return combinedReceipt{}, err
	}
	segments, err := scanRows(s, "SELECT id,ordinal,episode_id FROM episode_file_segments WHERE set_id=? ORDER BY ordinal", setID)
	if err != nil {
		return combinedReceipt{}, err
	}
	receipt := combinedReceipt{
		SetID: setID, FileID: set["file_id"].JS(), Replayed: replayed, At: set["at"].JS(),
		Title: combinedTitleRef{title["id"].JS(), title["name"].JS()}, Available: unavailable == "",
		Segments: make([]combinedReceiptSegment, 0, len(segments)),
	}
	for _, row := range segments {
		receipt.Segments = append(receipt.Segments, combinedReceiptSegment{
			ID: row["id"].JS(), Ordinal: row["ordinal"].JS(), EpisodeID: row["episode_id"].JS(),
		})
	}
	return receipt, nil
}
