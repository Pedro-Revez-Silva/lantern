package main

import (
	"context"
	"errors"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/nodeenv"
	"lantern/internal/routes"
)

type tvSelection struct {
	playback bool
	guide    bool
	capture  bool
}

func tvOwnership(env nodeenv.Options, selection api.Selection) (tvSelection, error) {
	tv := tvSelection{
		playback: slices.Contains(selection.Groups, routes.TVPlaybackGroup),
		guide:    slices.Contains(selection.Groups, routes.TVRefreshGroup),
		capture:  slices.Contains(selection.Groups, routes.DVRCaptureGroup),
	}
	switch env.TV.TunerOwner {
	case "", "node", "lanternd":
	default:
		return tv, errors.New("LANTERN_TV_TUNER_OWNER must be node or lanternd")
	}
	if (tv.playback || tv.guide) != (env.TV.TunerOwner == "lanternd") {
		return tv, errors.New("TV ownership conflict: LANTERN_TV_TUNER_OWNER=lanternd requires explicit tv-playback or tv-dvr selection, and vice versa")
	}
	if tv.guide && slices.Contains(selection.Groups, "tv-guide") {
		return tv, errors.New("TV ownership conflict: tv-dvr and the Node-backed tv-guide cannot be selected together")
	}
	if tv.capture && !tv.guide {
		return tv, errors.New("TV ownership conflict: dvr-hls-capture requires explicit tv-dvr selection")
	}
	if tv.capture && strings.TrimSpace(env.TV.ProgramSelections) != "" {
		return tv, errors.New("TV ownership conflict: dvr-hls-capture requires an empty LANTERN_IPTV_PROGRAM_SELECTIONS")
	}
	return tv, nil
}

func refusePendingCaptures(ctx context.Context, kernel *api.Kernel) error {
	return kernel.BackgroundRead(ctx, func(read *api.Background) error {
		var pending bool
		err := read.QueryRow(`SELECT EXISTS (
			SELECT 1 FROM dvr_recordings WHERE state IN ('scheduled','recording')
		)`).Scan(&pending)
		if err != nil {
			return err
		}
		if pending {
			return errors.New("TV ownership conflict: native TV ownership requires no pending recordings until DVR capture is ported")
		}
		return nil
	})
}
