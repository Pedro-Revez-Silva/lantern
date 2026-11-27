package routes

import (
	"context"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"syscall"

	"lantern/internal/api"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
	"lantern/internal/vod"
)

func (v vodRoutes) rangeSegment(r *api.Request, s *vodSession, read *vodRead, level vod.PlaybackLevel, index int) (api.Response, error) {
	plan := s.src.reviewed.plan
	if index < 0 || index >= plan.Count() {
		return api.Response{}, api.Fail(404, "This segment is unavailable.")
	}
	segment := vod.ReviewedSegment{Plan: plan, Index: index, Audio: s.audio,
		Level: vod.Level{Width: int(level.Width), Height: int(level.Height), VideoHeight: int(level.VideoHeight), Bitrate: int(level.Bitrate)}}
	work, err := vod.ReviewedSegmentArgs(segment)
	if err != nil {
		return api.Response{}, vodProcessError(err)
	}
	key := rangeSegmentKey(s, level, index)
	derived := vodDerived{tokens: work.Args, estimate: work.Estimate, session: s}
	if choice := s.caption; choice != nil {
		ctx, cancel := context.WithCancel(r.Context())
		defer cancel()
		stop := context.AfterFunc(read.ctx, cancel)
		defer stop()
		lease, err := v.loadCaptions(ctx, s.src, s.fingerprint, *choice)
		if err != nil {
			return api.Response{}, err
		}
		defer lease.release()
		if err := v.currentResource(r, read); err != nil {
			return api.Response{}, err
		}
		chunk, err := plan.Chunk(index)
		if err != nil {
			return api.Response{}, vodProcessError(err)
		}
		track := lease.entry.track.ReviewedSelection(plan.Timeline, chunk.First, chunk.End)
		first, count := float64(chunk.First), float64(chunk.End-chunk.First)
		visible, err := track.HasCaptions(first, count, choice.selection)
		if err != nil {
			return api.Response{}, vodProcessError(err)
		}
		if visible {
			key += "|" + vod.ReviewedRangeRenderer + "|" + choice.format.Renderer(choice.selection) + ":" + strconv.Itoa(choice.stream)
			derived.pin = lease.hold
			derived.compose = func(ctx context.Context) ([]string, []byte, error) {
				atlas, err := track.Render(ctx, first, count, choice.selection)
				if err != nil {
					if ctx.Err() != nil {
						err = api.Fail(499, mediaproc.MessageCancelled)
					}
					return nil, nil, vodProcessError(err)
				}
				if atlas == nil {
					return nil, nil, api.Fail(409, "The caption state changed. Reopen playback.")
				}
				burned := segment
				burned.Captions = atlas
				result, err := vod.ReviewedSegmentArgs(burned)
				return result.Args, atlas.Pixels, vodProcessError(err)
			}
		}
	}
	return v.derived(r, s.src, read, key, "ts", "video/mp2t", derived)
}

func (v vodRoutes) rangeEmbeddedSubtitle(r *api.Request, s *vodSession, read *vodRead, key string, tokens []string) (api.Response, error) {
	data, err := v.readCachedSubtitle(r, s.src, read, key, tokens)
	if err != nil {
		return api.Response{}, err
	}
	return v.rangeText(r, s, read, data, false, false)
}

func (v vodRoutes) readCachedSubtitle(r *api.Request, ref sourceRef, read *vodRead, key string, tokens []string) ([]byte, error) {
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stop := context.AfterFunc(read.ctx, cancel)
	defer stop()
	current := func() error { return v.currentResource(r, read) }
	handle, err := v.cachedVOD(ctx, ref, key, "vtt", vodDerived{estimate: vod.SubtitleEstimate, tokens: tokens}, current)
	if err != nil {
		return nil, err
	}
	defer handle.Close()
	data, err := io.ReadAll(io.LimitReader(handle.file, int64(vod.SubtitleEstimate)+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > int64(vod.SubtitleEstimate) {
		return nil, api.Fail(409, "This caption file is too large to show safely.")
	}
	return data, current()
}

func (v vodRoutes) rangeText(r *api.Request, s *vodSession, read *vodRead, data []byte, srt, sidecar bool) (api.Response, error) {
	current := func() error { return v.currentResource(r, read) }
	if err := current(); err != nil {
		return api.Response{}, err
	}
	if r.HTTP.Method != http.MethodHead {
		if err := read.delivered(r.Context(), current); err != nil {
			return api.Response{}, err
		}
	}
	plan := s.src.reviewed.plan
	start, end := plan.Timeline.ClockTime(float64(plan.First)), plan.Timeline.ClockTime(float64(plan.End))
	payload, err := vod.ClipTextCaptions(data, srt, sidecar, start, end)
	if err != nil {
		return api.Response{}, vodProcessError(err)
	}
	return api.Response{Status: 200, CacheControl: vodPrivate, ContentType: "text/vtt; charset=utf-8", Payload: payload}, nil
}

func (v vodRoutes) rangeSidecar(r *api.Request, s *vodSession, read *vodRead, id string) (api.Response, error) {
	defer read.done()
	data, srt, err := v.readReviewedSidecar(r, s, s.src, read, id, api.Fail(404, "This caption is unavailable."),
		api.Fail(409, "This caption file changed. Reopen playback."))
	if err != nil {
		return api.Response{}, err
	}
	return v.rangeText(r, s, read, data, srt, true)
}

func (v vodRoutes) readReviewedSidecar(r *api.Request, s *vodSession, ref sourceRef, read *vodRead, id string, missing, changed error) ([]byte, bool, error) {
	var caption ownedSidecar
	var path string
	err := v.live(r, func(scope *api.Scope) error {
		row, err := firstRow(scope, "SELECT path FROM subtitles WHERE id=? AND file_id=?", id, ref.fileID)
		if err != nil {
			return err
		}
		if row == nil {
			return missing
		}
		stored, _ := row["path"].Text()
		path, err = media.NewPointResolver(v.media, scope).MediaPath(stored)
		if err != nil {
			return refusal(err)
		}
		info, err := statPath(path)
		if err != nil || info.Mode&syscall.S_IFMT != syscall.S_IFREG {
			return missing
		}
		if info.Size > subtitleLimit {
			return api.Fail(409, "This caption file is too large to show safely.")
		}
		caption = ownedSidecar{id: id, path: stored, identity: info}
		return nil
	})
	if err != nil {
		return nil, false, err
	}
	if err := v.currentResource(r, read); err != nil {
		return nil, false, err
	}
	checkRow := func(scope *api.Scope) error {
		row, err := firstRow(scope, "SELECT path FROM subtitles WHERE id=? AND file_id=?", caption.id, ref.fileID)
		if err != nil {
			return err
		}
		if row == nil || !jsEqual(row["path"], caption.path) {
			return changed
		}
		return nil
	}
	owned := false
	for _, resource := range ref.sidecars {
		if resource.id == id && resource.identity.Dev == caption.identity.Dev && resource.identity.Ino == caption.identity.Ino {
			owned = true
			break
		}
	}
	claim := s.owner.claim
	if !owned {
		ctx, cancel := context.WithCancel(r.Context())
		defer cancel()
		stop := context.AfterFunc(read.ctx, cancel)
		defer stop()
		resources := []api.ClaimResource{ref.scope(), ref.sidecarScope(id, caption.identity)}
		claim, err = r.AcquireClaim(ctx, "playback", resources, func(scope *api.Scope) error {
			if err := v.checkCurrentSessionRows(scope, s); err != nil {
				return err
			}
			if err := s.owner.claim.Check(scope); err != nil {
				return err
			}
			return checkRow(scope)
		})
		if err != nil {
			return nil, false, err
		}
		defer claim.Release()
	}
	var file *os.File
	err = v.live(r, func(scope *api.Scope) error {
		if err := claim.Check(scope); err != nil {
			return err
		}
		if err := checkRow(scope); err != nil {
			return err
		}
		file, err = media.OpenForServing(v.media, scope, media.LibraryFile(caption.path))
		return refusal(err)
	})
	if err != nil {
		return nil, false, err
	}
	defer file.Close()
	var identity syscall.Stat_t
	if err := syscall.Fstat(int(file.Fd()), &identity); err != nil || !sameReadIdentity(caption.identity, identity) {
		return nil, false, changed
	}
	data, err := io.ReadAll(io.LimitReader(file, subtitleLimit+1))
	if err != nil {
		return nil, false, err
	}
	if len(data) > subtitleLimit {
		return nil, false, api.Fail(409, "This caption file is too large to show safely.")
	}
	if err := syscall.Fstat(int(file.Fd()), &identity); err != nil || !sameReadIdentity(caption.identity, identity) {
		return nil, false, changed
	}
	if err := v.live(r, func(scope *api.Scope) error {
		if err := claim.Check(scope); err != nil {
			return err
		}
		return checkRow(scope)
	}); err != nil {
		return nil, false, err
	}
	return data, strings.HasSuffix(strings.ToLower(path), ".srt"), nil
}
