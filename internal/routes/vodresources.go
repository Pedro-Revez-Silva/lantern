package routes

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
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
		case vodSubtitlePath.MatchString(path):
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
		facts := vod.AutoLevelFacts(level, s.dto.frameRate, vod.H264Codec(int(level.Height), s.dto.frameRate, "6400"), s.audio != nil)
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
	plan, err := vod.WholePlan(*s.clock, s.dto.frameRate)
	if err != nil {
		return api.Response{}, vodProcessError(err)
	}
	var text strings.Builder
	fmt.Fprintf(&text, "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:%.0f\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-INDEPENDENT-SEGMENTS\n", plan.TargetDuration)
	profile := mustEncode(s.profile)
	for i := range plan.Count {
		chunk, err := plan.Chunk(i)
		if err != nil {
			return api.Response{}, vodProcessError(err)
		}
		fmt.Fprintf(&text, "#EXTINF:%s,\n../segment/%s/%d.ts?profile=%s\n", toFixed6(chunk.Duration), id, i, profile)
	}
	text.WriteString("#EXT-X-ENDLIST\n")
	return playlistResponse(text.String()), nil
}

func (v vodRoutes) currentResource(r *api.Request, read *vodRead) error {
	return v.withSession(r, func(s *vodSession, _ *[]func()) error {
		if err := read.check(); err != nil {
			return err
		}
		if err := v.live(r, func(scope *api.Scope) error { return v.ownership.observe(scope) }); err != nil {
			return err
		}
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
	plan, err := vod.WholePlan(*s.clock, s.dto.frameRate)
	if err != nil {
		return api.Response{}, vodProcessError(err)
	}
	if index >= plan.Count {
		return api.Response{}, api.Fail(404, "This segment is unavailable.")
	}
	work, err := vod.SegmentArgs(vod.Segment{
		Clock: s.clock, Transport: s.transport, FormatStart: s.formatStart, FrameRate: s.dto.frameRate, Duration: s.dto.duration,
		Index: index, Video: s.video, Audio: s.audio, HDR: s.dto.hdr,
		Level: vod.Level{Width: int(level.Width), Height: int(level.Height), VideoHeight: int(level.VideoHeight), Bitrate: int(level.Bitrate)},
	})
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
	return v.derived(r, s, read, vodSegmentKey(s, level.ID, index, work), "ts", "video/mp2t", work.Estimate, work.Args, verify)
}

func (v vodRoutes) embeddedSubtitle(r *api.Request, s *vodSession, read *vodRead, digits string) (api.Response, error) {
	index, ok := jsSafeInteger(digits)
	if !ok {
		return api.Response{}, api.Fail(404, "This subtitle format requires a different renderer.")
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
			return v.derived(r, s, read, key, "vtt", "text/vtt; charset=utf-8", vod.SubtitleEstimate, args, nil)
		}
	}
	return api.Response{}, api.Fail(404, "This subtitle format requires a different renderer.")
}

func (v vodRoutes) derived(r *api.Request, s *vodSession, read *vodRead, key, extension, contentType string, estimate float64, tokens []string, verify func(context.Context, *mediaproc.Slot, *os.File) error) (api.Response, error) {
	args, err := vod.FFmpegArgs(vod.RenderArgs(tokens))
	if err != nil {
		return api.Response{}, vodProcessError(err)
	}
	ctx, cancel := context.WithCancel(r.Context())
	forget := context.AfterFunc(read.ctx, cancel)
	finish := func() {
		forget()
		cancel()
	}
	current := func() error { return v.currentResource(r, read) }
	hash := sha256.Sum256([]byte(key))
	handle, err := v.cache.get(ctx, cacheRequest{
		hash: hex.EncodeToString(hash[:]), extension: extension, estimate: estimate, check: current,
		owner: &CacheSourceOwner{Resources: []api.ClaimResource{s.src.scope()}, Verify: func() error {
			return v.kernel.BackgroundRead(v.life, func(scope *api.Background) error { return v.verifySource(scope, s.src) })
		}},
		build: func(ctx context.Context, slot *mediaproc.Slot, partial *os.File) error {
			file, err := v.openSource(v.kernel, s.src)
			if err != nil {
				return err
			}
			defer file.Close()
			_, err = v.runner.Run(ctx, slot, mediaproc.Job{Program: mediaproc.FFmpeg, Args: args, Inputs: []mediaproc.Input{mediaproc.Source(file)},
				Destination: &mediaproc.Destination{File: partial, Maximum: vod.RenderAllowance(estimate)}})
			if err == nil && verify != nil {
				err = verify(ctx, slot, partial)
			}
			return err
		},
	})
	if err != nil {
		finish()
		return api.Response{}, vodProcessError(err)
	}
	if err := current(); err != nil {
		handle.Close()
		finish()
		return api.Response{}, err
	}
	body := handle.body()
	return api.Response{Status: 200, CacheControl: vodPrivate, ContentType: contentType, Stream: func(w http.ResponseWriter, status int) {
		defer read.done()
		defer finish()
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
	ctx, cancel := context.WithCancel(r.Context())
	forgetOwner := context.AfterFunc(read.ctx, cancel)
	claim, err := r.AcquireClaim(ctx, "cache", []api.ClaimResource{s.src.scope()}, func(scope *api.Scope) error {
		return v.checkSessionRows(scope, s.src, s.target)
	})
	if err != nil {
		forgetOwner()
		cancel()
		return api.Response{}, err
	}
	forgetClaim := context.AfterFunc(claim.Context(), cancel)
	finish := func() {
		forgetOwner()
		forgetClaim()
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
	file, err := v.openSource(v.kernel, s.src)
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
		done := make(chan error, 1)
		go func() {
			_, err := v.runner.Run(ctx, slot, mediaproc.Job{Program: mediaproc.FFmpeg, Args: processArgs, Inputs: []mediaproc.Input{mediaproc.Source(file)}, Stream: chunks, Timeout: timeout})
			done <- err
		}()
		defer func() {
			cancel()
			if err := <-done; err != nil {
				panic(http.ErrAbortHandler)
			}
		}()
		w.WriteHeader(status)
		controller := http.NewResponseController(w)
		for chunk := range chunks {
			if ctx.Err() != nil || current() != nil || read.delivered(ctx, current) != nil {
				panic(http.ErrAbortHandler)
			}
			if _, err := w.Write(chunk); err != nil {
				panic(http.ErrAbortHandler)
			}
			_ = controller.Flush()
		}
	}}, nil
}
