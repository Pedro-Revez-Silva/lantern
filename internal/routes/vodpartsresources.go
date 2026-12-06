package routes

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
	"lantern/internal/vod"
)

func (v vodRoutes) partSegment(r *api.Request, s *vodSession, read *vodRead, level vod.PlaybackLevel, index int) (api.Response, error) {
	parts := s.parts
	if index < 0 || index >= parts.plan.Count {
		return api.Response{}, api.Fail(404, "This segment is unavailable.")
	}
	cut, err := parts.plan.Cut(index)
	if err != nil {
		return api.Response{}, vodProcessError(err)
	}
	member := parts.members[cut.Part]
	width, height := int(level.Width), int(level.VideoHeight)
	fit := vod.FitPartPicture(int(member.fact.Display.Width), int(member.fact.Display.Height), width, height)
	input := vod.PartSegment{Plan: parts.plan, Index: index, Origin: member.fact.Origin, Video: member.fact.Video.Index,
		Transport: member.fact.Transport, LadderFPS: s.dto.frameRate,
		Level: vod.Level{Width: width, Height: int(level.Height), VideoHeight: height, Bitrate: int(level.Bitrate)}}
	geometry := "scale"
	if fit.Width != width || fit.Height != height {
		input.Fit = &fit
		geometry = fmt.Sprintf("fit:%dx%d+%d+%d", fit.Width, fit.Height, fit.X, fit.Y)
	}
	audio := "no-audio"
	if s.audio != nil {
		input.Audio = parts.mapping.Audio[*s.audio].Members[cut.Part]
		if input.Audio == nil {
			input.Silence = true
			audio = "silence"
		} else {
			audio = "audio:" + strconv.Itoa(*input.Audio)
		}
	}
	work, err := vod.PartSegmentArgs(input)
	if err != nil {
		return api.Response{}, vodProcessError(err)
	}
	container := "mp4"
	if member.fact.Transport {
		container = vod.TSVersion
	}
	levelKey := level.ID + ":" + jsjson.FormatNumber(level.Width) + "x" + jsjson.FormatNumber(level.VideoHeight) + ":" + jsjson.FormatNumber(level.Bitrate)
	key := strings.Join([]string{"episode-parts-cut", strconv.Itoa(vod.PartsContract), vod.PartsClockVersion, vod.PartsRenderVersion,
		container, parts.id, parts.digest, member.fingerprint, strconv.Itoa(cut.Part), strconv.Itoa(index), audio, levelKey, geometry,
		jsjson.FormatNumber(s.dto.frameRate)}, "|")
	derived := vodDerived{tokens: work.Args, estimate: work.Estimate, verify: v.verifyPartCut(cut), session: s, heldPicture: work.HeldPicture, heldVideo: input.Video}
	if fact := parts.bitmap(cut.Part); fact != nil {
		ctx, cancel := r.Kernel().WithCancellation(r.Context(), read.ctx)
		defer cancel()
		lease, err := v.readPartBitmap(ctx, member, fact, parts.selection)
		if err != nil {
			return api.Response{}, err
		}
		defer lease.release()
		if err := v.currentResource(r, read); err != nil {
			return api.Response{}, err
		}
		track := lease.entry.track
		visible, err := track.HasCaptions(cut.SourceStart, cut.SourceDuration, parts.selection)
		if err != nil {
			return api.Response{}, vodProcessError(err)
		}
		if visible {
			key += "|" + fact.Format.Renderer(parts.selection) + ":" + strconv.Itoa(fact.Index) + "|" + vod.BitmapFrameRenderer + "|" + vod.PGSRenderer
			derived.pin = lease.hold
			derived.compose = func(ctx context.Context) ([]string, []byte, error) {
				atlas, err := track.Render(ctx, cut.SourceStart, cut.SourceDuration, parts.selection)
				if err != nil {
					if ctx.Err() != nil {
						err = api.Fail(499, mediaproc.MessageCancelled)
					}
					return nil, nil, vodProcessError(err)
				}
				if atlas == nil {
					return nil, nil, api.Fail(409, "The caption state changed. Reopen playback.")
				}
				burned := input
				burned.Captions = atlas
				result, err := vod.PartSegmentArgs(burned)
				return result.Args, atlas.Pixels, vodProcessError(err)
			}
		}
	}
	return v.derived(r, member.ref, read, key, "ts", "video/mp2t", derived)
}

func (v vodRoutes) verifyPartCut(cut vod.PartCut) func(context.Context, *mediaproc.Slot, *os.File) error {
	return func(ctx context.Context, slot *mediaproc.Slot, partial *os.File) error {
		args, err := vod.FFprobeArgs(vod.TransportVerifyArgs())
		if err != nil {
			return err
		}
		file, err := media.OpenForServing(v.media, nil, media.DerivedDescriptor(partial))
		if err != nil {
			return err
		}
		defer file.Close()
		output, err := v.runner.Run(ctx, slot, mediaproc.Job{Program: mediaproc.FFprobe, Args: args,
			Inputs: []mediaproc.Input{mediaproc.Source(file)}, Timeout: probeTimeout, MaxOutput: 4000000})
		if err != nil {
			return err
		}
		return vod.CheckPartSegmentFrames([]byte(output), cut)
	}
}

func (v vodRoutes) partSubtitles(r *api.Request, s *vodSession, read *vodRead, index int) (api.Response, error) {
	parts := s.parts
	if index < 0 || index >= len(parts.mapping.Captions) || parts.mapping.Captions[index].Kind != "text" {
		return api.Response{}, api.Fail(404, "This subtitle format requires a different renderer.")
	}
	var pieces []vod.PartText
	for i, ref := range parts.mapping.Captions[index].Members {
		if ref == nil {
			continue
		}
		member, clock := parts.members[i], parts.plan.Parts[i]
		piece := vod.PartText{Start: clock.Start, Duration: clock.Duration}
		var err error
		if ref.Kind == "sidecar" {
			changed := api.Fail(409, "A caption file of this episode changed. Reopen playback.")
			piece.Data, piece.SRT, err = v.readReviewedSidecar(r, s, member.ref, read, ref.ID, changed, changed)
			piece.Sidecar = true
		} else {
			args, problem := vod.SubtitleArgs(*ref.Index)
			if problem != nil {
				return api.Response{}, vodProcessError(problem)
			}
			key := "episode-parts-subtitle-v1|" + member.fingerprint + "|" + strconv.Itoa(*ref.Index)
			piece.Data, err = v.readCachedSubtitle(r, member.ref, read, key, args)
		}
		if err != nil {
			var known *api.Error
			if !errors.As(err, &known) {
				err = api.Fail(409, "A caption of this episode could not be read. Reopen playback.")
			}
			return api.Response{}, err
		}
		if err := v.currentResource(r, read); err != nil {
			return api.Response{}, err
		}
		pieces = append(pieces, piece)
	}
	current := func() error { return v.currentResource(r, read) }
	if err := current(); err != nil {
		return api.Response{}, err
	}
	response := api.Response{Status: 200, CacheControl: vodPrivate, ContentType: "text/vtt; charset=utf-8"}
	if r.HTTP.Method != http.MethodHead {
		if err := read.delivered(r.Context(), current); err != nil {
			return api.Response{}, err
		}
		payload, err := vod.MergePartText(pieces)
		if err != nil {
			return api.Response{}, vodProcessError(err)
		}
		response.Payload = payload
	}
	return response, nil
}
