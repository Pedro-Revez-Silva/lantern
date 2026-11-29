package routes

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/vod"
)

type partsChosen struct {
	titleID, episodeID string
	fileIDs            []string
}

var partsChoicesFields = []api.Field{
	{Name: "titleId", Check: api.Text(api.Length(1, 100))},
	{Name: "episodeId", Check: api.Text(api.Length(1, 100))},
	{Name: "fileIds", Check: partsChosenIDs},
}

func partsChosenIDs(input any) (any, bool) {
	raw, ok := input.([]any)
	if !ok || len(raw) < 2 || len(raw) > 8 {
		return nil, false
	}
	ids := make([]string, len(raw))
	for i, value := range raw {
		id, ok := value.(string)
		if !ok || jsstring.CodePoints(id) < 1 || jsstring.CodePoints(id) > 100 {
			return nil, false
		}
		ids[i] = jsstring.WellFormed(id)
	}
	return ids, true
}

func partsSelection(f fields) partsChosen {
	return partsChosen{jsstring.WellFormed(f.text("titleId")), jsstring.WellFormed(f.text("episodeId")), f.value("fileIds").([]string)}
}

type partsInspectionState struct {
	title   media.Row
	episode combinedEpisodeSnapshot
	members []partsAdminMember
}

func (p partsAdmin) checked(s *api.Scope, selected partsChosen, claim *api.Claim) (partsInspectionState, error) {
	if err := requirePartsAdmin(s); err != nil {
		return partsInspectionState{}, err
	}
	title, episode, err := partsAdminTarget(s, selected.titleID, selected.episodeID)
	if err != nil {
		return partsInspectionState{}, err
	}
	seen := map[string]bool{}
	for _, fileID := range selected.fileIDs {
		if seen[fileID] {
			return partsInspectionState{}, api.Fail(400, partsAdminCount)
		}
		seen[fileID] = true
	}
	if len(seen) < 2 || len(seen) > 8 {
		return partsInspectionState{}, api.Fail(400, partsAdminCount)
	}
	members := make([]partsAdminMember, 0, len(seen))
	for _, fileID := range selected.fileIDs {
		member, err := p.member(s, selected.titleID, selected.episodeID, fileID)
		if err != nil {
			return partsInspectionState{}, err
		}
		members = append(members, member)
	}
	if err := p.eligible(s, selected.titleID, selected.episodeID, members, claim); err != nil {
		return partsInspectionState{}, err
	}
	if claim != nil {
		if err := claim.Check(s); err != nil {
			return partsInspectionState{}, err
		}
	}
	return partsInspectionState{title, episode, members}, nil
}

func partsMembersEqual(old, current []partsAdminMember) bool {
	return len(old) == len(current) && slices.EqualFunc(old, current, func(a, b partsAdminMember) bool {
		return a.digest == b.digest && sameReadIdentity(a.stat, b.stat)
	})
}

func (p partsAdmin) withInspection(r *api.Request, selected partsChosen, finished func(partsInspectionState, []vod.PartMemberFact, *api.Claim) (api.Response, error)) (api.Response, error) {
	var initial partsInspectionState
	err := r.Read(func(s *api.Scope) error {
		var err error
		initial, err = p.checked(s, selected, nil)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	resources := make([]api.ClaimResource, len(initial.members))
	for i, member := range initial.members {
		resources[i] = member.scope()
	}
	claim, err := r.AcquireClaim(r.Context(), "conversion", resources, requirePartsAdmin)
	if err != nil {
		return api.Response{}, err
	}
	defer claim.Release()
	check := func(s *api.Scope) error {
		current, err := p.checked(s, selected, claim)
		if err != nil {
			return err
		}
		if !partsMembersEqual(initial.members, current.members) {
			return api.Fail(409, partsAdminProvenance)
		}
		return nil
	}
	if err := r.Read(check); err != nil {
		return api.Response{}, err
	}
	facts := make([]vod.PartMemberFact, len(initial.members))
	var problems []string
	for i, member := range initial.members {
		fact, warnings, err := p.measurePart(r, member, i+1, claim)
		if err != nil {
			return api.Response{}, err
		}
		facts[i] = fact
		for _, warning := range warnings {
			problems = append(problems, fmt.Sprintf("File %d: %s", i+1, warning))
		}
		if err := r.Read(check); err != nil {
			return api.Response{}, err
		}
	}
	if len(problems) != 0 {
		return api.Response{}, api.Fail(409, strings.Join(problems, " "))
	}
	return finished(initial, facts, claim)
}

func (p partsAdmin) measurePart(r *api.Request, member partsAdminMember, ordinal int, claim *api.Claim) (vod.PartMemberFact, []string, error) {
	var result vod.PartMemberFact
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stop := context.AfterFunc(claim.Context(), cancel)
	defer stop()
	ref := sourceRef{fileID: member.fileID(), libraryID: member.library.ID, rowPath: member.path(), path: member.path(), identity: member.stat}
	identity := scanIdentityOf(member.stat)
	key := digestText(strings.Join([]string{"episode-parts-review-probe-v1", ref.fileID, identity.device, identity.inode, identity.size, identity.mtime}, "|"))
	playback := p.combined.vod
	metadata, err := playback.probeContext(ctx, r.Kernel(), ref, key)
	if err != nil {
		return result, nil, err
	}
	streams, _ := vod.Optional(metadata, "streams").([]any)
	var video any
	for _, stream := range streams {
		if vod.Optional(stream, "codec_type") == "video" && !vod.Truthy(vod.Optional(vod.Optional(stream, "disposition"), "attached_pic")) {
			video = stream
			break
		}
	}
	if video == nil {
		return result, nil, api.Fail(409, "A chosen file has no video stream.")
	}
	fpsNum, fpsDen, err := partsMeasureRate(video)
	if err != nil {
		return result, nil, err
	}
	clock, err := playback.videoClockContext(ctx, r.Kernel(), ref, key, metadata, video, false)
	if err != nil {
		return result, nil, err
	}
	display, err := vod.Dimensions(video)
	if err != nil {
		return result, nil, mapped(err)
	}
	format := vod.Optional(metadata, "format")
	origin, _ := vod.ClockSeconds(vod.Optional(format, "start_time"))
	name, _ := vod.Optional(format, "format_name").(string)
	result = vod.PartMemberFact{
		Ordinal: ordinal, FileID: ref.fileID, Clock: clock, FPSNum: fpsNum, FPSDen: fpsDen, Origin: origin,
		Transport: vod.Transport(format), FormatName: name, Display: display,
		Video: vod.PartVideoFact{Index: int(combinedNumber(video, "index")), Codec: api.JSString(vod.Optional(video, "codec_name")),
			Width: int(combinedNumber(video, "width")), Height: int(combinedNumber(video, "height"))},
		Audio: []vod.PartAudioFact{}, Text: []vod.PartTrackFact{}, Bitmap: []vod.PartBitmapFact{}, Sidecars: []vod.PartSidecarFact{},
	}
	partsMeasureTracks(&result, video, format, streams)
	err = r.Read(func(s *api.Scope) error {
		if err := requirePartsAdmin(s); err != nil {
			return err
		}
		if err := claim.Check(s); err != nil {
			return err
		}
		sidecars, err := scanRows(s, "SELECT id,language,label FROM subtitles WHERE file_id=? ORDER BY rowid", ref.fileID)
		if err != nil {
			return err
		}
		for _, row := range sidecars {
			result.Sidecars = append(result.Sidecars, vod.PartSidecarFact{
				ID: scanText(row, "id"), Language: scanText(row, "language"), Label: scanText(row, "label"),
			})
		}
		return nil
	})
	var problems []string
	if vod.IsHDR(video) {
		problems = append(problems, "HDR files cannot be joined into one episode yet.")
	}
	if clock.Phase < 0 {
		problems = append(problems, "This file’s first picture starts before its container clock, which joined episodes do not support yet.")
	}
	return result, problems, err
}

func partsMeasureRate(video any) (int, int, error) {
	rate := vod.Optional(video, "avg_frame_rate")
	if !vod.Truthy(rate) {
		rate = vod.Optional(video, "r_frame_rate")
	}
	if !vod.Truthy(rate) {
		rate = "24/1"
	}
	values := vod.Numbers(vod.JSString(rate))
	n, d := vod.Round(vod.At(values, 0)), vod.Round(vod.At(values, 1))
	if !vod.Truthy(d) {
		d = 1
	}
	if !(n > 0 && d > 0) || n > 1<<53-1 || d > 1<<53-1 {
		return 0, 0, api.Fail(409, "A chosen file has no usable frame rate.")
	}
	switch {
	case n > 60*d:
		return 60, 1, nil
	case n < d:
		return 1, 1, nil
	default:
		return int(n), int(d), nil
	}
}

func partsMeasureTracks(fact *vod.PartMemberFact, video, format any, streams []any) {
	for _, track := range vod.Tracks(streams, "audio") {
		index := slices.IndexFunc(streams, func(s any) bool { return vod.JSEqual(vod.Optional(s, "index"), track.Index) })
		var channels *int
		if index >= 0 {
			n := combinedNumber(streams[index], "channels")
			if vod.Truthy(n) {
				number := int(n)
				channels = &number
			}
		}
		fact.Audio = append(fact.Audio, vod.PartAudioFact{Index: int(api.Number(track.Index)), Codec: api.JSString(track.Codec),
			Channels: channels, Language: track.Language, Label: track.Label})
	}
	for _, track := range vod.Tracks(streams, "subtitle") {
		codec := api.JSString(track.Codec)
		index := int(api.Number(track.Index))
		if track.Supported {
			fact.Text = append(fact.Text, vod.PartTrackFact{Index: index, Codec: codec, Language: track.Language, Label: track.Label})
		}
		kind := map[string]vod.BitmapFormat{vod.PGSCodec: vod.BitmapPGS, vod.DVDCodec: vod.BitmapDVD, vod.DVBCodec: vod.BitmapDVB}[codec]
		if kind == "" {
			continue
		}
		stream := slices.IndexFunc(streams, func(s any) bool { return vod.JSEqual(vod.Optional(s, "index"), track.Index) })
		if stream < 0 {
			continue
		}
		bitmap := vod.PartBitmapFact{Index: index, Codec: codec, Format: kind, Language: track.Language, Label: track.Label}
		if kind == vod.BitmapDVD {
			w, h := combinedNumber(streams[stream], "width"), combinedNumber(streams[stream], "height")
			if w > 0 && h > 0 {
				bitmap.Canvas = &vod.BitmapSize{Width: int(w), Height: int(h)}
			}
		}
		plan, _ := vod.WholePlan(fact.Clock, float64(fact.FPSNum)/float64(fact.FPSDen))
		capability := vod.BitmapCapability(streams[stream], video, plan.Duration, vod.Optional(format, "start_time"))
		if capability != nil && !capability.Available {
			reason := capability.Reason
			if reason == "" {
				reason = "unavailable"
			}
			bitmap.Unavailable = &reason
		}
		fact.Bitmap = append(fact.Bitmap, bitmap)
	}
}

func partsTimeline(facts []vod.PartMemberFact) (vod.PartsTimeline, vod.PartsClock, error) {
	inputs := make([]vod.PartClockInput, len(facts))
	timeline := vod.PartsTimeline{Version: vod.PartsContract, Clock: vod.PartsClockVersion, Members: facts}
	for i, m := range facts {
		inputs[i] = vod.PartClockInput{FileID: m.FileID, Clock: m.Clock, FPSNum: m.FPSNum, FPSDen: m.FPSDen}
		timeline.MaxFPS = math.Max(timeline.MaxFPS, float64(m.FPSNum)/float64(m.FPSDen))
		if m.Display.Width*m.Display.Height > timeline.Output.Width*timeline.Output.Height {
			timeline.Output = vod.PartOutput{Size: m.Display, Reference: i + 1}
		}
	}
	plan, err := vod.NewPartsClock(inputs)
	if err != nil {
		return timeline, plan, api.Fail(409, partsAdminTimeline)
	}
	for _, member := range plan.Parts {
		cut, err := plan.Cut(member.FirstChunk)
		if err != nil || len(cut.Frames) == 0 {
			return timeline, plan, api.Fail(409, partsAdminTimeline)
		}
	}
	timeline.Duration, timeline.DurationTicks = plan.Duration(), plan.DurationTicks
	return timeline, plan, nil
}

func partsNormalization(t vod.PartsTimeline) []string {
	lines := []string{}
	rates := map[[2]int]bool{}
	for _, m := range t.Members {
		rates[[2]int{m.FPSNum, m.FPSDen}] = true
		fit := vod.FitPartPicture(int(m.Display.Width), int(m.Display.Height), int(t.Output.Width), int(t.Output.Height))
		switch {
		case fit.Width != int(t.Output.Width) || fit.Height != int(t.Output.Height):
			lines = append(lines, fmt.Sprintf("File %d (%d×%d) is shown whole inside the episode’s %d×%d picture, with black bars; nothing is cropped.",
				m.Ordinal, int(m.Display.Width), int(m.Display.Height), int(t.Output.Width), int(t.Output.Height)))
		case m.Display != t.Output.Size:
			lines = append(lines, fmt.Sprintf("File %d (%d×%d) is scaled to the episode’s %d×%d picture.",
				m.Ordinal, int(m.Display.Width), int(m.Display.Height), int(t.Output.Width), int(t.Output.Height)))
		}
	}
	if len(rates) > 1 {
		lines = append(lines, "Each file keeps its own frame rate; every original picture plays once, on one episode clock.")
	}
	return lines
}

type partsTrackDTO struct {
	Index       int     `json:"index"`
	Kind        string  `json:"kind"`
	Codec       string  `json:"codec"`
	Language    string  `json:"language"`
	Label       string  `json:"label"`
	Channels    any     `json:"channels"`
	Format      any     `json:"format"`
	Unavailable *string `json:"unavailable"`
}

type partsMemberRetained struct {
	Observations int  `json:"observations"`
	Scanned      bool `json:"scanned"`
	Numbering    int  `json:"numbering"`
	Downloads    int  `json:"downloads"`
	Label        any  `json:"label"`
	LabelEvents  int  `json:"labelEvents"`
}

type partsMemberFactsDTO struct {
	FileID         any                   `json:"fileId"`
	CatalogueOrder int                   `json:"catalogueOrder"`
	Label          any                   `json:"label"`
	LibraryName    any                   `json:"libraryName"`
	Container      string                `json:"container"`
	SizeBytes      any                   `json:"sizeBytes"`
	Duration       float64               `json:"duration"`
	Width          int                   `json:"width"`
	Height         int                   `json:"height"`
	FrameRate      string                `json:"frameRate"`
	Codec          string                `json:"codec"`
	Audio          []*jsjson.Object      `json:"audio"`
	Captions       []*jsjson.Object      `json:"captions"`
	Sidecars       []vod.PartSidecarFact `json:"sidecars"`
	Retained       partsMemberRetained   `json:"retained"`
}

func (track partsTrackDTO) value(audio bool) *jsjson.Object {
	value := jsjson.NewObject()
	value.Set("index", track.Index)
	value.Set("kind", track.Kind)
	value.Set("codec", track.Codec)
	value.Set("language", track.Language)
	value.Set("label", track.Label)
	if audio {
		value.Set("channels", track.Channels)
	} else {
		value.Set("format", track.Format)
	}
	value.Set("unavailable", track.Unavailable)
	return value
}

func partsFactsDTO(s *api.Scope, file media.Row, provenance conversionProvenanceRows, fact vod.PartMemberFact, order int) (partsMemberFactsDTO, error) {
	library, err := firstRow(s, "SELECT name FROM library_sources WHERE id=?", file["library_id"].JS())
	if err != nil {
		return partsMemberFactsDTO{}, err
	}
	retained := provenance.retained()
	var size any
	if info, err := statPath(scanText(file, "path")); err == nil {
		size = info.Size
	}
	result := partsMemberFactsDTO{
		FileID: file["id"].JS(), CatalogueOrder: order, Label: retained.Label, LibraryName: library["name"].JS(),
		Container: partsAdminContainer(scanText(file, "mime")), SizeBytes: size,
		Duration: (fact.Clock.End - math.Min(0, fact.Clock.Phase)) / 90000, Width: int(fact.Display.Width), Height: int(fact.Display.Height),
		FrameRate: strconv.Itoa(fact.FPSNum) + "/" + strconv.Itoa(fact.FPSDen), Codec: fact.Video.Codec,
		Audio: []*jsjson.Object{}, Captions: []*jsjson.Object{}, Sidecars: fact.Sidecars,
		Retained: partsMemberRetained{retained.Observations, retained.Scanned, retained.Numbering, retained.Downloads, retained.Label, len(provenance.LabelEvents)},
	}
	for _, audio := range fact.Audio {
		result.Audio = append(result.Audio, (partsTrackDTO{Index: audio.Index, Kind: "audio", Codec: audio.Codec, Language: audio.Language,
			Label: audio.Label, Channels: audio.Channels}).value(true))
	}
	captions := make([]partsTrackDTO, 0, len(fact.Text)+len(fact.Bitmap))
	for _, text := range fact.Text {
		captions = append(captions, partsTrackDTO{Index: text.Index, Kind: "text", Codec: text.Codec, Language: text.Language, Label: text.Label})
	}
	for _, bitmap := range fact.Bitmap {
		captions = append(captions, partsTrackDTO{Index: bitmap.Index, Kind: "bitmap", Codec: bitmap.Codec, Language: bitmap.Language,
			Label: bitmap.Label, Format: bitmap.Format, Unavailable: bitmap.Unavailable})
	}
	slices.SortStableFunc(captions, func(a, b partsTrackDTO) int { return a.Index - b.Index })
	for _, caption := range captions {
		result.Captions = append(result.Captions, caption.value(false))
	}
	return result, nil
}

func partsOrders(s *api.Scope, titleID, episodeID string) (map[string]int, error) {
	rows, err := scanRows(s, "SELECT id FROM files WHERE title_id=? AND episode_id=? ORDER BY rowid", titleID, episodeID)
	if err != nil {
		return nil, err
	}
	orders := make(map[string]int, len(rows))
	for i, row := range rows {
		orders[scanText(row, "id")] = i + 1
	}
	return orders, nil
}

func (p partsAdmin) inspect(r *api.Request) (api.Response, error) {
	if err := partsAdminRate(r); err != nil {
		return api.Response{}, err
	}
	raw, err := r.ReadJSON()
	if err != nil {
		return api.Response{}, err
	}
	input, err := api.StrictShape(raw, partsChoicesFields...)
	if err != nil {
		return api.Response{}, api.Fail(400, partsAdminCount)
	}
	selected := partsSelection(fields{input})
	return p.withInspection(r, selected, func(state partsInspectionState, facts []vod.PartMemberFact, _ *api.Claim) (api.Response, error) {
		body := struct {
			Members       []partsMemberFactsDTO `json:"members"`
			Duration      any                   `json:"duration"`
			Normalization []string              `json:"normalization"`
			Refusal       *string               `json:"refusal"`
		}{Members: []partsMemberFactsDTO{}, Normalization: []string{}}
		timeline, _, err := partsTimeline(facts)
		if err == nil {
			body.Duration, body.Normalization = timeline.Duration, partsNormalization(timeline)
		} else {
			var failure *api.Error
			if !errors.As(err, &failure) {
				return api.Response{}, err
			}
			body.Refusal = &failure.Message
		}
		err = r.Read(func(s *api.Scope) error {
			if err := requirePartsAdmin(s); err != nil {
				return err
			}
			orders, err := partsOrders(s, selected.titleID, selected.episodeID)
			if err != nil {
				return err
			}
			for i, member := range state.members {
				info, err := partsFactsDTO(s, member.file, member.provenance, facts[i], orders[member.fileID()])
				if err != nil {
					return err
				}
				body.Members = append(body.Members, info)
			}
			return nil
		})
		return api.JSON(body), err
	})
}

func partsAdminJSON(value any) ([]byte, error) {
	standard, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	node, err := jsjson.Parse(string(standard))
	if err != nil {
		return nil, err
	}
	return jsjson.Marshal(node)
}
