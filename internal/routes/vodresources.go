package routes

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
	"lantern/internal/vod"
)

const (
	vodPlaylist           = "application/vnd.apple.mpegurl"
	vodPrivate            = "private, no-store"
	vodQualityUnavailable = "This quality is unavailable."
)

var (
	vodMediaPlaylist = regexp.MustCompile(`^level/([0-9]+)\.m3u8$`)
	vodSegmentPath   = regexp.MustCompile(`^segment/([0-9]+)/([0-9]+)\.ts$`)
	vodSubtitlePath  = regexp.MustCompile(`^subtitle/([0-9]+)\.vtt$`)
	vodSidecarPath   = regexp.MustCompile(`^sidecar/([a-zA-Z0-9_-]{1,64})\.vtt$`)
)

func (v vodRoutes) resource(r *api.Request, path string) (api.Response, error) {
	var response api.Response
	var session *vodSession
	var admitted *vodRead
	var level vod.PlaybackLevel
	var index int64
	head := r.HTTP.Method == http.MethodHead
	err := v.withSession(r, func(s *vodSession, _ *[]func()) error {
		session = s
		switch {
		case s.src.reviewed != nil && (path == "original" || path == "remux.mp4"):
			return api.Fail(404, "Reviewed episode ranges play in Auto only.")
		case s.parts != nil && (path == "original" || path == "remux.mp4" || strings.HasPrefix(path, "sidecar/")):
			return api.Fail(404, "Episodes joined from separate files play in Auto only.")
		case s.mode == "adaptive" && path == "master.m3u8":
			var err error
			response, err = masterPlaylist(r, s)
			return err
		case s.mode == "adaptive" && vodMediaPlaylist.MatchString(path):
			var err error
			response, err = mediaPlaylist(s, vodMediaPlaylist.FindStringSubmatch(path)[1])
			return err
		case s.mode == "direct" && path == "original":
		case s.mode == "remux" && path == "remux.mp4":
			if start := s.dto.startTime; math.IsNaN(start) || start < 0 || start >= s.dto.duration {
				return api.Fail(400, "Choose a valid playback position.")
			}
			if head {
				response = vodHead("video/mp4")
				return nil
			}
		case vodSegmentPath.MatchString(path):
			if s.mode != "adaptive" {
				return api.Fail(404, "This playback mode cannot serve that resource.")
			}
		case vodSubtitlePath.MatchString(path) || s.src.reviewed != nil && vodSidecarPath.MatchString(path):
		default:
			return api.Fail(404, "Playback resource unavailable.")
		}
		var err error
		admitted, err = v.ownership.admit(func(owner *api.Claim) error {
			return v.live(r, func(scope *api.Scope) error {
				if err := v.ownership.observe(scope); err != nil {
					return err
				}
				if v.ownership.isStrict() && !v.ownership.tracked(s.owner) {
					return api.Fail(409, messageVodUntrackedRefused)
				}
				return owner.Check(scope)
			})
		}, s.owner, head)
		if err != nil {
			return err
		}
		if match := vodSegmentPath.FindStringSubmatch(path); match != nil {
			if err := v.checkEncoder(s); err != nil {
				return err
			}
			level, err = findVodLevel(s, match[1])
			if err != nil {
				return err
			}
			var ok bool
			index, ok = jsSafeInteger(match[2])
			if !ok {
				return api.Fail(404, "This segment is unavailable.")
			}
		}
		return nil
	})
	if err != nil {
		if admitted != nil {
			admitted.done()
		}
		return api.Response{}, err
	}
	if admitted == nil {
		return response, nil
	}
	handed := false
	defer func() {
		if !handed {
			admitted.done()
		}
	}()
	switch path {
	case "original":
		response, err = v.original(r, session, admitted)
	case "remux.mp4":
		response, err = v.remux(r, session, admitted)
	default:
		if match := vodSubtitlePath.FindStringSubmatch(path); match != nil {
			response, err = v.embeddedSubtitle(r, session, admitted, match[1])
		} else if match := vodSidecarPath.FindStringSubmatch(path); match != nil {
			response, err = v.rangeSidecar(r, session, admitted, match[1])
			return response, err
		} else {
			response, err = v.segment(r, session, admitted, level, int(index))
		}
	}
	handed = err == nil && response.Status != http.StatusRequestedRangeNotSatisfiable
	return response, err
}

func vodHead(contentType string) api.Response {
	return api.Response{Status: 200, ContentType: contentType, CacheControl: vodPrivate, Stream: func(w http.ResponseWriter, status int) {
		w.WriteHeader(status)
	}}
}

func playlistResponse(playlist string) api.Response {
	return api.Response{Status: 200, ContentType: vodPlaylist, CacheControl: vodPrivate, Payload: []byte(playlist)}
}

func masterPlaylist(r *api.Request, s *vodSession) (api.Response, error) {
	rawCap, _ := r.SearchParam("cap")
	cap := api.Number(rawCap)
	var text strings.Builder
	text.WriteString("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-INDEPENDENT-SEGMENTS\n")
	count := 0
	for _, level := range s.dto.levels {
		if cap != 0 && !math.IsNaN(cap) && level.Height > cap {
			continue
		}
		count++
		facts := vod.AutoLevelFacts(level, s.dto.frameRate, vod.H264Codec(int(level.Height), s.dto.frameRate, s.encoder.codecPrefix()), s.audio != nil)
		bitrate := level.Bitrate
		codecs := facts.VideoCodec
		if s.audio != nil {
			bitrate += float64(vod.AutoAudio.Bitrate)
			codecs += "," + vod.AutoAudio.Codec
		}
		fmt.Fprintf(&text, "#EXT-X-STREAM-INF:BANDWIDTH=%s,AVERAGE-BANDWIDTH=%s,RESOLUTION=%sx%s,FRAME-RATE=%s,CODECS=\"%s\"\nlevel/%s.m3u8?profile=%s\n",
			jsjson.FormatNumber(facts.Bandwidth), jsjson.FormatNumber(bitrate), jsjson.FormatNumber(level.Width), jsjson.FormatNumber(level.VideoHeight), toFixed(s.dto.frameRate, 3), codecs, level.ID, mustEncode(s.profile))
	}
	if count == 0 {
		return api.Response{}, api.Fail(400, "The quality cap excludes all variants.")
	}
	return playlistResponse(text.String()), nil
}

func findVodLevel(s *vodSession, id string) (vod.PlaybackLevel, error) {
	for _, level := range s.dto.levels {
		if level.ID == id {
			return level, nil
		}
	}
	return vod.PlaybackLevel{}, api.Fail(404, vodQualityUnavailable)
}

func mediaPlaylist(s *vodSession, id string) (api.Response, error) {
	if _, err := findVodLevel(s, id); err != nil {
		return api.Response{}, err
	}
	var count int
	var target float64
	var chunkDuration func(int) (float64, error)
	if s.parts != nil {
		plan := s.parts.plan
		count, target = plan.Count, plan.TargetDuration
		chunkDuration = plan.ChunkDuration
	} else if s.src.reviewed != nil {
		plan := s.src.reviewed.plan
		count, target = plan.Count(), vod.ReviewedChunkSeconds
		chunkDuration = func(i int) (float64, error) {
			chunk, err := plan.Chunk(i)
			return chunk.Duration, err
		}
	} else {
		plan, err := vod.WholePlan(*s.clock, s.dto.frameRate)
		if err != nil {
			return api.Response{}, vodProcessError(err)
		}
		count, target = plan.Count, plan.TargetDuration
		chunkDuration = func(i int) (float64, error) {
			chunk, err := plan.Chunk(i)
			return chunk.Duration, err
		}
	}
	var text strings.Builder
	fmt.Fprintf(&text, "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:%.0f\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-INDEPENDENT-SEGMENTS\n", target)
	profile := mustEncode(s.profile)
	for i := range count {
		duration, err := chunkDuration(i)
		if err != nil {
			return api.Response{}, vodProcessError(err)
		}
		fmt.Fprintf(&text, "#EXTINF:%s,\n../segment/%s/%d.ts?profile=%s\n", toFixed6(duration), id, i, profile)
	}
	text.WriteString("#EXT-X-ENDLIST\n")
	return playlistResponse(text.String()), nil
}

func (v vodRoutes) currentResource(r *api.Request, read *vodRead) error {
	return v.withSessionCheck(r, func(scope *api.Scope) error {
		if err := read.check(); err != nil {
			return err
		}
		return v.ownership.observe(scope)
	}, func(s *vodSession, _ *[]func()) error {
		if err := read.check(); err != nil {
			return err
		}
		if v.ownership.isStrict() && !v.ownership.tracked(s.owner) {
			return api.Fail(409, messageVodUntrackedRefused)
		}
		return nil
	})
}

func (v vodRoutes) original(r *api.Request, s *vodSession, read *vodRead) (api.Response, error) {
	var source streamSource
	if err := r.Read(func(scope *api.Scope) error {
		var err error
		source, err = v.resolveStream(scope, s.fileID)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	if !sameReadIdentity(s.src.identity, source.identity) {
		return api.Response{}, api.Fail(409, messageSourceChanged)
	}
	if err := v.currentResource(r, read); err != nil {
		return api.Response{}, err
	}
	span, ok := parseRange(r.HTTP.Header.Values("Range"), source.identity.Size)
	if !ok {
		return invalidVODRange(source.identity.Size), nil
	}
	return v.serveOriginal(r, source, span, read, func(scope *api.Scope) error {
		if err := s.owner.claim.Check(scope); err != nil {
			return err
		}
		return v.revalidateStream(scope, source)
	}, func() error { return v.currentResource(r, read) }, func() {})
}

func vodSegmentKey(s *vodSession, level string, i int, work vod.SegmentWork) string {
	clock := s.clock
	videoEnd := "undefined"
	if clock.VideoEnd != nil {
		videoEnd = jsjson.FormatNumber(*clock.VideoEnd)
	}
	key := strings.Join([]string{vod.ClockVersion, jsjson.FormatNumber(clock.Phase), jsjson.FormatNumber(clock.End),
		videoEnd, jsjson.FormatNumber(clock.Slack), jsjson.FormatNumber(s.dto.frameRate)}, ":")
	audio := "null"
	if s.audio != nil {
		audio = strconv.Itoa(*s.audio)
	}
	key += "|" + s.fingerprint + "|" + audio + "|" + level + "|" + strconv.Itoa(i)
	if s.audio != nil {
		key += "|" + vod.AudioSeamVersion
	}
	if work.Tail {
		key += "|" + vod.TailVersion
	}
	if work.Transport {
		key += "|" + vod.TSVersion
	}
	return key
}

func (v vodRoutes) segment(r *api.Request, s *vodSession, read *vodRead, level vod.PlaybackLevel, index int) (api.Response, error) {
	if s.parts != nil {
		return v.partSegment(r, s, read, level, index)
	}
	if s.src.reviewed != nil {
		return v.rangeSegment(r, s, read, level, index)
	}
	plan, err := vod.WholePlan(*s.clock, s.dto.frameRate)
	if err != nil {
		return api.Response{}, vodProcessError(err)
	}
	if index >= plan.Count {
		return api.Response{}, api.Fail(404, "This segment is unavailable.")
	}
	segment := vod.Segment{
		Clock: s.clock, Transport: s.transport, FormatStart: s.formatStart, FrameRate: s.dto.frameRate, Duration: s.dto.duration,
		Index: index, Video: s.video, Audio: s.audio, HDR: s.dto.hdr, VAAPI: s.encoder.device,
		Level: vod.Level{Width: int(level.Width), Height: int(level.Height), VideoHeight: int(level.VideoHeight), Bitrate: int(level.Bitrate)},
	}
	work, err := vod.SegmentArgs(segment)
	if err != nil {
		return api.Response{}, vodProcessError(err)
	}
	var verify func(context.Context, *mediaproc.Slot, *os.File) error
	if work.Verify {
		verify = func(ctx context.Context, slot *mediaproc.Slot, partial *os.File) error {
			args, err := vod.FFprobeArgs(vod.TransportVerifyArgs())
			if err != nil {
				return err
			}
			file, err := media.OpenForServing(v.media, nil, media.DerivedDescriptor(partial))
			if err != nil {
				return err
			}
			defer file.Close()
			output, err := v.runner.Run(ctx, slot, mediaproc.Job{Program: mediaproc.FFprobe, Args: args, Inputs: []mediaproc.Input{mediaproc.Source(file)}, Timeout: probeTimeout, MaxOutput: probeOutput})
			if err != nil {
				return err
			}
			return vod.CheckTransportFrames([]byte(output), *s.clock, s.dto.frameRate, work.Start, work.Length)
		}
	}
	key := vodSegmentKey(s, level.ID, index, work)
	if segment.VAAPI != "" {
		key += "|" + vod.VAAPIContract + ":" + segment.VAAPI
	}
	derived := vodDerived{estimate: work.Estimate, tokens: work.Args, verify: verify, session: s, heldPicture: work.HeldPicture, heldVideo: segment.Video}
	if choice := s.caption; choice != nil {
		ctx, cancel := r.Kernel().WithCancellation(r.Context(), read.ctx)
		defer cancel()
		lease, err := v.loadCaptions(ctx, s.src, s.fingerprint, *choice)
		if err != nil {
			return api.Response{}, err
		}
		defer lease.release()
		if err := v.currentResource(r, read); err != nil {
			return api.Response{}, err
		}
		track := lease.entry.track
		visible, err := track.HasCaptions(work.Start, work.Length, choice.selection)
		if err != nil {
			return api.Response{}, vodProcessError(err)
		}
		if visible {
			key += "|" + choice.format.Renderer(choice.selection) + ":" + strconv.Itoa(choice.stream) + "|" + vod.BitmapFrameRenderer
			derived.pin = lease.hold
			derived.compose = func(ctx context.Context) ([]string, []byte, error) {
				atlas, err := track.Render(ctx, work.Start, work.Length, choice.selection)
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
				result, err := vod.SegmentArgs(burned)
				return result.Args, atlas.Pixels, vodProcessError(err)
			}
		}
	}
	return v.derived(r, s.src, read, key, "ts", "video/mp2t", derived)
}

func (v vodRoutes) embeddedSubtitle(r *api.Request, s *vodSession, read *vodRead, digits string) (api.Response, error) {
	index, ok := jsSafeInteger(digits)
	if !ok {
		return api.Response{}, api.Fail(404, "This subtitle format requires a different renderer.")
	}
	if s.parts != nil {
		defer read.done()
		return v.partSubtitles(r, s, read, int(index))
	}
	for _, track := range s.dto.subtitles {
		record := track.(*jsjson.Object)
		number, _ := record.Get("index")
		url, _ := record.Get("url")
		if vod.JSEqual(number, float64(index)) && url != nil {
			args, err := vod.SubtitleArgs(int(index))
			if err != nil {
				return api.Response{}, vodProcessError(err)
			}
			key := "subtitle-v1|" + s.fingerprint + "|" + strconv.FormatInt(index, 10)
			if s.src.reviewed != nil {
				defer read.done()
				return v.rangeEmbeddedSubtitle(r, s, read, key, args)
			}
			return v.derived(r, s.src, read, key, "vtt", "text/vtt; charset=utf-8", vodDerived{estimate: vod.SubtitleEstimate, tokens: args})
		}
	}
	return api.Response{}, api.Fail(404, "This subtitle format requires a different renderer.")
}

type vodDerived struct {
	estimate    float64
	tokens      []string
	session     *vodSession
	pin         func() func()
	compose     func(context.Context) ([]string, []byte, error)
	verify      func(context.Context, *mediaproc.Slot, *os.File) error
	heldPicture *float64
	heldVideo   int
}

func (v vodRoutes) derived(r *api.Request, ref sourceRef, read *vodRead, key, extension, contentType string, work vodDerived) (api.Response, error) {
	ctx, cancel := r.Kernel().WithCancellation(r.Context(), read.ctx)
	current := func() error { return v.currentResource(r, read) }
	handle, err := v.cachedVOD(ctx, ref, key, extension, work, current)
	if err != nil {
		cancel()
		return api.Response{}, err
	}
	body := handle.body()
	return api.Response{Status: 200, CacheControl: vodPrivate, ContentType: contentType, Stream: func(w http.ResponseWriter, status int) {
		defer read.done()
		defer cancel()
		defer handle.Close()
		h := w.Header()
		h.Set("Content-Length", strconv.FormatInt(body.end, 10))
		h.Set("X-Lantern-Cache", "derived")
		w.WriteHeader(status)
		if r.HTTP.Method != http.MethodHead {
			writeVodBody(ctx, w, body, read, current)
		}
	}}, nil
}

func (v vodRoutes) cachedVOD(ctx context.Context, ref sourceRef, key, extension string, work vodDerived, current func() error) (*cacheHandle, error) {
	args, err := vod.FFmpegArgs(vod.RenderArgs(work.tokens, work.heldPicture))
	if err != nil {
		return nil, vodProcessError(err)
	}
	hash := sha256.Sum256([]byte(key))
	handle, err := v.cache.get(ctx, cacheRequest{
		hash: hex.EncodeToString(hash[:]), extension: extension, estimate: work.estimate, check: current, pin: work.pin,
		owner: &CacheSourceOwner{Resources: []api.ClaimResource{ref.scope()}, Verify: func(ctx context.Context) error {
			return v.kernel.BackgroundRead(ctx, func(scope *api.Background) error { return v.verifySource(scope, ref) })
		}},
		build: func(ctx context.Context, slot *mediaproc.Slot, partial *os.File) error {
			if work.session != nil {
				if err := v.checkEncoder(work.session); err != nil {
					return err
				}
			}
			job := mediaproc.Job{Program: mediaproc.FFmpeg, Args: args,
				Destination:      &mediaproc.Destination{File: partial, Maximum: vod.RenderAllowance(work.estimate)},
				CheckDiagnostics: vod.HeldPictureCheck(work.heldPicture, work.heldVideo)}
			var atlas []byte
			if work.compose != nil {
				tokens, pixels, err := work.compose(ctx)
				if err != nil {
					return err
				}
				job.Args, err = vod.FFmpegArgs(vod.RenderArgs(tokens, work.heldPicture))
				if err != nil {
					return vodProcessError(err)
				}
				atlas = pixels
				if err := v.kernel.BackgroundRead(ctx, func(scope *api.Background) error { return v.verifySource(scope, ref) }); err != nil {
					return err
				}
			}
			file, err := v.openSource(ctx, v.kernel, ref)
			if err != nil {
				return err
			}
			defer file.Close()
			job.Inputs = []mediaproc.Input{mediaproc.Source(file)}
			if atlas != nil {
				job.Inputs = append(job.Inputs, mediaproc.Atlas(atlas))
			}
			_, err = v.runner.Run(ctx, slot, job)
			if work.session != nil && work.session.encoder.backend == "vaapi" {
				err = v.encoder.renderResult(work.session.encoder.device, err, v.kernel.Now())
			}
			if err == nil && work.verify != nil {
				err = work.verify(ctx, slot, partial)
			}
			return err
		},
	})
	if err != nil {
		return nil, vodProcessError(err)
	}
	if err := current(); err != nil {
		handle.Close()
		return nil, err
	}
	return handle, nil
}

func writeVodBody(ctx context.Context, w http.ResponseWriter, body *fileBody, read *vodRead, current func() error) {
	for body.position < body.end {
		if ctx.Err() != nil || read.ctx.Err() != nil || current() != nil {
			panic(http.ErrAbortHandler)
		}
		chunk, err := body.next()
		if err != nil || current() != nil {
			panic(http.ErrAbortHandler)
		}
		if err := read.delivered(ctx, current); err != nil {
			panic(http.ErrAbortHandler)
		}
		if _, err := w.Write(chunk); err != nil {
			panic(http.ErrAbortHandler)
		}
	}
}

func (v vodRoutes) remux(r *api.Request, s *vodSession, read *vodRead) (api.Response, error) {
	args, err := vod.RemuxArgs(s.dto.startTime, s.video, s.audio)
	if err != nil {
		return api.Response{}, vodProcessError(err)
	}
	processArgs, err := vod.FFmpegArgs(args)
	if err != nil {
		return api.Response{}, vodProcessError(err)
	}
	ctx, cancel := r.Kernel().WithCancellation(r.Context(), read.ctx)
	claim, err := r.AcquireClaim(ctx, "cache", []api.ClaimResource{s.src.scope()}, func(scope *api.Scope) error {
		return v.checkSessionRows(scope, s.src, s.target)
	})
	if err != nil {
		cancel()
		return api.Response{}, err
	}
	ctx, cancelClaim := r.Kernel().WithCancellation(ctx, claim.Context())
	finish := func() {
		cancelClaim()
		cancel()
		claim.Release()
	}
	slot, err := v.runner.Acquire(ctx)
	if err != nil {
		finish()
		return api.Response{}, vodProcessError(err)
	}
	current := func() error {
		if err := v.currentResource(r, read); err != nil {
			return err
		}
		return v.live(r, claim.Check)
	}
	file, err := v.openSource(ctx, v.kernel, s.src)
	if err == nil {
		err = current()
	}
	if err != nil {
		if file != nil {
			file.Close()
		}
		slot.Release()
		finish()
		return api.Response{}, err
	}
	timeout := time.Duration(math.Ceil((s.dto.duration-s.dto.startTime+120)*1000)) * time.Millisecond
	return api.Response{Status: 200, ContentType: "video/mp4", CacheControl: vodPrivate, Stream: func(w http.ResponseWriter, status int) {
		defer read.done()
		defer finish()
		defer slot.Release()
		defer file.Close()
		chunks := make(chan []byte)
		done := make(chan struct{})
		var runErr error
		if !v.tasks.Go(func() {
			_, runErr = v.runner.Run(ctx, slot, mediaproc.Job{Program: mediaproc.FFmpeg, Args: processArgs, Inputs: []mediaproc.Input{mediaproc.Source(file)}, Stream: chunks, Timeout: timeout})
			slot.Release()
			close(done)
		}) {
			panic(http.ErrAbortHandler)
		}
		defer func() {
			cancel()
			<-done
		}()
		w.WriteHeader(status)
		controller := http.NewResponseController(w)
		for chunk := range chunks {
			if ctx.Err() != nil || current() != nil || read.delivered(ctx, current) != nil {
				panic(http.ErrAbortHandler)
			}
			if n, err := w.Write(chunk); err != nil || n != len(chunk) {
				panic(http.ErrAbortHandler)
			}
			if err := controller.Flush(); err != nil && !errors.Is(err, http.ErrNotSupported) {
				panic(http.ErrAbortHandler)
			}
		}
		<-done
		if runErr != nil {
			panic(http.ErrAbortHandler)
		}
	}}, nil
}
