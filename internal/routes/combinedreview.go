package routes

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/vod"
)

const (
	combinedPlaybackBusy = "One of these episodes or this file is being played now. Try again after playback ends."
	combinedWatched      = "At least one chosen episode already has viewing history, progress or imported history on this server. Reviewed ranges are registered only for episodes no profile has watched; nothing was changed."
	combinedReviewStale  = "An episode changed since this review. Review the ranges again."
	combinedReviewGone   = "This review is unavailable. Review the ranges again."
	combinedReviewWrong  = "This review does not match. Review the ranges again."
)

type combinedRequested struct {
	Start float64 `json:"start"`
	End   float64 `json:"end"`
}

type combinedProposed struct {
	EpisodeID string
	combinedRequested
}

type combinedProposal struct {
	candidateID, titleID string
	ranges               []combinedProposed
	evidence             *string
}

func combinedReviewInput(r *api.Request) (combinedProposal, error) {
	input, err := shaped(r, true, []api.Field{
		{Name: "candidateId", Check: api.Text(api.Matches(bindingPreviewID))},
		{Name: "titleId", Check: api.Text(api.Length(1, 100))},
		{Name: "ranges", Check: combinedProposedRanges},
		{Name: "evidence", Optional: true, Check: api.Nullable(api.Text(api.Length(0, 200), combinedPlainText))},
	})
	if err != nil {
		return combinedProposal{}, err
	}
	proposal := combinedProposal{
		candidateID: input.text("candidateId"), titleID: input.text("titleId"), ranges: input.value("ranges").([]combinedProposed),
	}
	if text, ok := input.value("evidence").(string); ok {
		text = jsstring.Trim(text)
		if text != "" {
			proposal.evidence = &text
		}
	}
	return proposal, nil
}

func combinedPlainText(text string) (string, bool) {
	return text, strings.IndexFunc(text, func(r rune) bool { return r <= 31 || r == 127 }) == -1
}

func combinedRangeNumber(value any) (any, bool) {
	n, ok := value.(float64)
	return n, ok && n >= 0 && n <= combinedMaxDuration
}

func combinedProposedRanges(value any) (any, bool) {
	values, ok := value.([]any)
	if !ok || len(values) < 2 || len(values) > 8 {
		return nil, false
	}
	results := make([]combinedProposed, 0, len(values))
	for _, item := range values {
		object, err := api.StrictShape(item,
			api.Field{Name: "episodeId", Check: api.Text(api.Length(1, 100))},
			api.Field{Name: "start", Check: combinedRangeNumber},
			api.Field{Name: "end", Check: combinedRangeNumber})
		if err != nil {
			return nil, false
		}
		f := fields{object}
		results = append(results, combinedProposed{jsstring.WellFormed(f.text("episodeId")), combinedRequested{
			Start: f.value("start").(float64), End: f.value("end").(float64),
		}})
	}
	return results, true
}

func (p combinedProposal) episodes() []string {
	ids := make([]string, len(p.ranges))
	for i, span := range p.ranges {
		ids[i] = span.EpisodeID
	}
	return ids
}

type combinedEpisodeSnapshot struct {
	ID      string `json:"id"`
	TitleID string `json:"title_id"`
	Season  int    `json:"season"`
	Number  int    `json:"number"`
	Name    string `json:"name"`
}

type combinedReviewRange struct {
	Episode   combinedEpisodeSnapshot `json:"episode"`
	Requested combinedRequested       `json:"requested"`
	First     int                     `json:"first"`
	End       int                     `json:"end"`
}

type combinedReviewData struct {
	TitleID        string                `json:"titleId"`
	Timeline       vod.ReviewedTimeline  `json:"timeline"`
	TimelineDigest string                `json:"timelineDigest"`
	Evidence       *string               `json:"evidence"`
	Ranges         []combinedReviewRange `json:"ranges"`
}

func (d combinedReviewData) episodes() []string {
	ids := make([]string, len(d.Ranges))
	for i, part := range d.Ranges {
		ids[i] = part.Episode.ID
	}
	return ids
}

func combinedTimelineDigest(timeline vod.ReviewedTimeline) string {
	data, _ := jsjson.Marshal([]any{"combined-timeline-v1", timeline})
	return digestText(string(data))
}

func combinedTargets(s *api.Scope, titleID string, ids []string) (media.Row, []combinedEpisodeSnapshot, error) {
	title, err := visibleCombinedTitle(s, titleID)
	if err != nil {
		return nil, nil, err
	}
	if title == nil {
		return nil, nil, api.Fail(404, "Choose an existing series available to this profile.")
	}
	if !jsEqual(title["kind"], "series") {
		return nil, nil, api.Fail(400, "Reviewed episode ranges belong to a series.")
	}
	seen := make(map[string]bool, len(ids))
	for _, id := range ids {
		seen[id] = true
	}
	if len(ids) < 2 || len(ids) > 8 || len(seen) != len(ids) {
		return nil, nil, api.Fail(400, "Choose a different episode for each range.")
	}
	snapshots := make([]combinedEpisodeSnapshot, 0, len(ids))
	for _, id := range ids {
		episode, err := combinedEpisode(s, titleID, id)
		if err != nil {
			return nil, nil, err
		}
		if episode == nil {
			return nil, nil, api.Fail(404, "Each episode must be an existing episode of this series.")
		}
		snapshots = append(snapshots, *episode)
	}
	return title, snapshots, nil
}

func combinedEpisode(s *api.Scope, titleID, id string) (*combinedEpisodeSnapshot, error) {
	episode, err := firstRow(s, "SELECT id,title_id,season,number,name FROM episodes WHERE id=? AND title_id=?", id, titleID)
	if err != nil || episode == nil {
		return nil, err
	}
	name, named := episode["name"].Text()
	season, seasonal := number(episode["season"])
	episodeNumber, numbered := number(episode["number"])
	if !named || !seasonal || !numbered || season != math.Trunc(season) || episodeNumber != math.Trunc(episodeNumber) {
		return nil, api.ErrUnproven
	}
	return &combinedEpisodeSnapshot{id, titleID, int(season), int(episodeNumber), name}, nil
}

func combinedHasHistory(s *api.Scope, ids []string, fileID string) (bool, error) {
	args := make([]any, len(ids))
	for i, id := range ids {
		args[i] = id
	}
	marks := strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",")
	type historyTable struct {
		name, column string
		optional     bool
	}
	tables := []historyTable{
		{"progress", "item_id", false}, {"viewing_sessions", "item_id", false},
		{"media_version_progress", "item_id", true}, {"episode_segment_progress", "item_id", false},
		{"history_import_entries", "item_id", true}, {"history_import_mappings", "episode_id", true},
	}
	if fileID != "" {
		tables = append(tables, historyTable{"episode_segment_viewings", "item_id", false})
	}
	for _, table := range tables {
		if table.optional {
			ready, err := tableExists(s, table.name)
			if err != nil {
				return false, err
			}
			if !ready {
				continue
			}
		}
		condition := table.column + " IN (" + marks + ")"
		parameters := args
		if fileID != "" && table.name == "media_version_progress" {
			condition += " OR file_id=?"
			parameters = append(slices.Clone(args), fileID)
		}
		row, err := firstRow(s, "SELECT 1 FROM "+table.name+" WHERE "+condition+" LIMIT 1", parameters...)
		if err != nil || row != nil {
			return row != nil, err
		}
	}
	return false, nil
}

func (c *combinedRoutes) checkTargetsUnwatched(s *api.Scope, ids []string, path string) error {
	watched, err := combinedHasHistory(s, ids, "")
	if err != nil {
		return err
	}
	if watched {
		return api.Fail(409, combinedWatched)
	}
	if c.vod != nil && c.vod.involves(s.Now(), involvementQuery{Paths: []string{path}, EpisodeIDs: ids}) {
		return api.Fail(409, combinedPlaybackBusy)
	}
	return nil
}

func combinedAbsolute(t vod.ReviewedTimeline, frame int) float64 {
	v := t.Video
	return float64(v.OriginPts)*float64(v.TBNum)/float64(v.TBDen) + combinedRangeDuration(t, 0, frame)
}

func combinedRanges(timeline vod.ReviewedTimeline, proposed []combinedProposed, episodes []combinedEpisodeSnapshot) ([]combinedReviewRange, error) {
	zero, rate := timeline.ClockTime(0), timeline.FPS()
	frame := func(position float64) int {
		return int(math.Max(0, math.Ceil((position-zero)*rate-1e-6)))
	}
	result := make([]combinedReviewRange, len(proposed))
	for i, proposal := range proposed {
		if proposal.End <= proposal.Start {
			return nil, api.Fail(400, fmt.Sprintf("Range %d must end after it starts.", i+1))
		}
		start, end := frame(proposal.Start), frame(proposal.End)
		if end > timeline.Video.Frames {
			return nil, api.Fail(400, fmt.Sprintf("Range %d ends after the last frame of this file.", i+1))
		}
		if end <= start {
			return nil, api.Fail(400, fmt.Sprintf("Range %d contains no whole frame.", i+1))
		}
		result[i] = combinedReviewRange{episodes[i], proposal.combinedRequested, start, end}
	}
	for i := 1; i < len(result); i++ {
		if result[i-1].End > result[i].First {
			return nil, api.Fail(400, fmt.Sprintf("Ranges %d and %d overlap or are out of order. Enter the ranges in source order; gaps between them are allowed.", i, i+1))
		}
	}
	halfFrame := combinedRangeDuration(timeline, 0, 1) / 2
	for _, audio := range timeline.Audio {
		start := float64(audio.StartPts) * float64(audio.TBNum) / float64(audio.TBDen)
		end := float64(audio.EndPts) * float64(audio.TBNum) / float64(audio.TBDen)
		if start > combinedAbsolute(timeline, result[0].First)+halfFrame ||
			end < combinedAbsolute(timeline, result[len(result)-1].End)-halfFrame {
			return nil, combinedGridRefusal("An audio stream does not cover every range.")
		}
	}
	return result, nil
}

func (p combinedProbe) boundaries(ctx context.Context, timeline vod.ReviewedTimeline, ranges []combinedReviewRange) error {
	ticks := combinedTicks(timeline)
	tolerance := math.Max(1, ticks*.01)
	verified := map[int]bool{}
	for _, span := range ranges {
		for _, boundary := range []int{span.First, span.End} {
			if verified[boundary] {
				continue
			}
			verified[boundary] = true
			var wanted []float64
			for _, frame := range []int{boundary - 1, boundary} {
				if frame >= 0 && frame < timeline.Video.Frames {
					wanted = append(wanted, float64(timeline.Video.OriginPts)+float64(frame)*ticks)
				}
			}
			if len(wanted) == 0 {
				continue
			}
			at := combinedAbsolute(timeline, boundary)
			interval := jsjson.FormatFixed(math.Max(0, at-2), 6) + "%" + jsjson.FormatFixed(at+1, 6)
			_, err := p.run(ctx, 20*time.Second, 4000, func(line []byte) error {
				value, _, _ := bytes.Cut(line, []byte{','})
				text := jsstring.Trim(string(value))
				decoded, err := strconv.ParseInt(text, 10, 64)
				if err != nil || !combinedPTS.MatchString(text) {
					return nil
				}
				for i, position := range wanted {
					if math.Abs(float64(decoded)-position) <= tolerance {
						wanted[i] = math.NaN()
					}
				}
				return nil
			}, "-read_intervals", interval, "-select_streams", strconv.Itoa(timeline.Video.Index),
				"-show_entries", "frame=pts", "-of", "csv=p=0")
			if err != nil {
				return err
			}
			for _, position := range wanted {
				if !math.IsNaN(position) {
					return combinedGridRefusal("A boundary frame could not be decoded at its exact time.")
				}
			}
		}
	}
	return nil
}

func existingCombinedTimeline(source combinedSource) (*vod.ReviewedTimeline, error) {
	data, err := combinedStagedData(source.row)
	if err != nil {
		return nil, err
	}
	raw, present := data.Get("timeline")
	if !present || raw == nil {
		return nil, nil
	}
	encoded, err := jsjson.Marshal(raw)
	if err != nil {
		return nil, err
	}
	timeline, err := vod.ReadReviewedTimeline(encoded)
	if err != nil {
		return nil, api.ErrUnproven
	}
	return &timeline, nil
}

type combinedReviewState struct {
	source   combinedSource
	episodes []combinedEpisodeSnapshot
}

func (c *combinedRoutes) reviewState(s *api.Scope, p combinedProposal) (combinedReviewState, error) {
	source, err := c.candidate(s, p.candidateID)
	if err != nil {
		return combinedReviewState{}, err
	}
	ids := p.episodes()
	_, episodes, err := combinedTargets(s, p.titleID, ids)
	if err != nil {
		return combinedReviewState{}, err
	}
	if err = c.checkTargetsUnwatched(s, ids, source.path()); err != nil {
		return combinedReviewState{}, err
	}
	return combinedReviewState{source, episodes}, nil
}

func (c *combinedRoutes) previewRanges(r *api.Request) (api.Response, error) {
	if err := combinedRate(r); err != nil {
		return api.Response{}, err
	}
	proposal, err := combinedReviewInput(r)
	if err != nil {
		return api.Response{}, err
	}
	now := r.Now()
	var state combinedReviewState
	if err := r.Read(func(s *api.Scope) error {
		var err error
		state, err = c.reviewState(s, proposal)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	original := state.source
	check := func(s *api.Scope) error {
		current, err := c.reviewState(s, proposal)
		if err != nil {
			return err
		}
		if !original.same(current.source) {
			return api.Fail(409, combinedChanged)
		}
		state = current
		return nil
	}
	claim, err := r.AcquireClaim(r.Context(), "conversion", []api.ClaimResource{original.scope()}, check)
	if err != nil {
		return api.Response{}, err
	}
	defer claim.Release()
	probe := c.candidateProbe(r, original, claim)
	timeline, err := existingCombinedTimeline(state.source)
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
	ranges, err := combinedRanges(*timeline, proposal.ranges, state.episodes)
	if err != nil {
		return api.Response{}, err
	}
	if err := probe.boundaries(r.Context(), *timeline, ranges); err != nil {
		return api.Response{}, err
	}
	data := combinedReviewData{proposal.titleID, *timeline, combinedTimelineDigest(*timeline), proposal.evidence, ranges}
	id := randomID()
	err = r.Write(func(w *api.Writing) error {
		if err := check(&w.Scope); err != nil {
			return err
		}
		if err := claim.Check(&w.Scope); err != nil {
			return err
		}
		return saveCombinedPreview(w, id, state.source.row, data, now)
	})
	if err != nil {
		return api.Response{}, err
	}
	return c.combinePreviewResponse(r, id, data)
}

func saveCombinedPreview(w *api.Writing, id string, candidate media.Row, data combinedReviewData, now int64) error {
	payload, err := jsjson.Marshal(data)
	if err != nil {
		return err
	}
	return saveCombinedStaging(w, id, candidate, "combined-episodes-v1", nil, data, payload, now)
}

func saveCombinedStaging(w *api.Writing, id string, candidate media.Row, version string, source []any, data combinedReviewData, payload []byte, now int64) error {
	expiresAt := now + combinedReviewMS
	fields := []any{candidate["library_id"].JS(), candidate["library_digest"].JS(), candidate["path"].JS()}
	coordinates := []any{candidate["device"].JS(), candidate["inode"].JS(), candidate["size"].JS(), candidate["mtime"].JS()}
	hash := []any{version, 1, id, w.Profile.ID, w.Profile.AccountID}
	hash = append(hash, fields...)
	hash = append(hash, coordinates...)
	hash = append(hash, source...)
	hash = append(hash, data.TimelineDigest, data.TitleID, data.Ranges, data.Evidence, expiresAt)
	encoded, err := jsjson.Marshal(hash)
	if err != nil {
		return err
	}
	if err := combinedPrune(w, now); err != nil {
		return err
	}
	if _, err := w.Exec("DELETE FROM combined_episode_staging WHERE kind='preview' AND profile_id=? AND confirmed_at IS NULL", w.Profile.ID); err != nil {
		return err
	}
	if _, err := w.Exec(`DELETE FROM combined_episode_staging WHERE kind='preview' AND confirmed_at IS NULL AND id NOT IN
		(SELECT id FROM combined_episode_staging WHERE kind='preview' AND confirmed_at IS NULL ORDER BY created_at DESC LIMIT 49)`); err != nil {
		return err
	}
	args := []any{id, w.Profile.ID, w.Profile.AccountID}
	args = append(args, fields...)
	args = append(args, candidate["relative"].JS())
	args = append(args, coordinates...)
	args = append(args, string(payload), digestText(string(encoded)), now, expiresAt)
	_, err = w.Exec(`INSERT INTO combined_episode_staging
		(id,kind,profile_id,account_id,library_id,library_digest,path,relative,device,inode,size,mtime,data,digest,created_at,expires_at)
		VALUES (?,'preview',?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, args...)
	return err
}

type combinedEffective struct {
	Start      float64 `json:"start"`
	End        float64 `json:"end"`
	FirstFrame int     `json:"firstFrame"`
	EndFrame   int     `json:"endFrame"`
}

type combinedExcluded struct {
	Kind  string `json:"kind"`
	After any    `json:"after"`
	combinedEffective
}

type combinedReviewed struct {
	Ordinal   int               `json:"ordinal"`
	EpisodeID string            `json:"episodeId"`
	Season    int               `json:"season"`
	Number    int               `json:"number"`
	Name      string            `json:"name"`
	Requested combinedRequested `json:"requested"`
	Effective combinedEffective `json:"effective"`
	Duration  float64           `json:"duration"`
}

func (d combinedReviewData) reviewedRanges() ([]combinedReviewed, []combinedExcluded) {
	ranges := make([]combinedReviewed, 0, len(d.Ranges))
	excluded := make([]combinedExcluded, 0, len(d.Ranges)+1)
	effective := func(first, last int) combinedEffective {
		return combinedEffective{d.Timeline.ClockTime(float64(first)), d.Timeline.ClockTime(float64(last)), first, last}
	}
	last := 0
	for i, span := range d.Ranges {
		if span.First > last {
			kind, after := "gap", any(i)
			if i == 0 {
				kind, after = "head", nil
			}
			excluded = append(excluded, combinedExcluded{kind, after, effective(last, span.First)})
		}
		ranges = append(ranges, combinedReviewed{i + 1, span.Episode.ID, span.Episode.Season, span.Episode.Number,
			span.Episode.Name, span.Requested, effective(span.First, span.End), combinedRangeDuration(d.Timeline, span.First, span.End)})
		last = span.End
	}
	if last < d.Timeline.Video.Frames {
		excluded = append(excluded, combinedExcluded{"tail", len(d.Ranges), effective(last, d.Timeline.Video.Frames)})
	}
	return ranges, excluded
}

type combinedTitleRef struct {
	ID   any `json:"id"`
	Name any `json:"name"`
}

type combinedCaptionCounts struct {
	Text    int `json:"text"`
	Sidecar int `json:"sidecars"`
	Bitmap  int `json:"bitmap"`
}

type combinedPreviewDTO struct {
	ID        any                   `json:"id"`
	Digest    any                   `json:"digest"`
	CreatedAt any                   `json:"createdAt"`
	ExpiresAt any                   `json:"expiresAt"`
	Title     combinedTitleRef      `json:"title"`
	Candidate any                   `json:"candidate"`
	Ranges    []combinedReviewed    `json:"ranges"`
	Excluded  []combinedExcluded    `json:"excluded"`
	Captions  combinedCaptionCounts `json:"captions"`
	Evidence  *string               `json:"evidence"`
}

func (c *combinedRoutes) combinePreviewResponse(r *api.Request, id string, data combinedReviewData) (api.Response, error) {
	var response combinedPreviewDTO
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
		facts, err := c.facts(s, row, data.Timeline)
		if err != nil {
			return err
		}
		ranges, excluded := data.reviewedRanges()
		response = combinedPreviewDTO{
			ID: id, Digest: row["digest"].JS(), CreatedAt: row["created_at"].JS(), ExpiresAt: row["expires_at"].JS(),
			Title: combinedTitleRef{title["id"].JS(), title["name"].JS()}, Candidate: facts, Ranges: ranges, Excluded: excluded,
			Captions: combinedCaptionCounts{facts.TextCaptions, facts.SidecarCaptions, facts.BitmapCaptions}, Evidence: data.Evidence,
		}
		return nil
	})
	return api.Response{Status: http.StatusCreated, Body: response}, err
}

func readCombinedReview(row media.Row) (combinedReviewData, error) {
	raw := []byte(scanText(row, "data"))
	var data combinedReviewData
	if err := json.Unmarshal(raw, &data); err != nil {
		return data, api.ErrUnproven
	}
	canonical, err := jsjson.Marshal(data)
	if err != nil || !bytes.Equal(raw, canonical) || len(data.Ranges) < 2 || len(data.Ranges) > 8 {
		return data, api.ErrUnproven
	}
	timeline, err := jsjson.Marshal(data.Timeline)
	if err != nil {
		return data, err
	}
	if _, err := vod.ReadReviewedTimeline(timeline); err != nil {
		return data, api.ErrUnproven
	}
	return data, nil
}
