package routes

import (
	"bytes"
	"context"
	"errors"
	"math"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
	"lantern/internal/vod"
)

const (
	combinedMaxFrames   = 200000
	combinedMaxDuration = 172800
	combinedProbeFailed = "FFprobe could not read this file."
	combinedProbeLong   = "This file is too long to inspect frame by frame."
	combinedChanged     = "This file changed on disk since you chose it. Browse the folder again."
	combinedMissing     = "This file changed or is no longer available. Browse the folder again."
)

var combinedRatio = regexp.MustCompile(`^([0-9]+)/([0-9]+)$`)
var combinedPTS = regexp.MustCompile(`^-?[0-9]+$`)
var combinedPacketDuration = regexp.MustCompile(`^[0-9]+$`)

type combinedSource struct {
	row     media.Row
	library media.Library
	stat    syscall.Stat_t
	fileID  string
}

func (s combinedSource) path() string {
	return scanText(s.row, "path")
}

func (s combinedSource) scope() api.ClaimResource {
	id := s.fileID
	if id == "" {
		id = "file-" + digestText(s.path())[:24]
	}
	return api.FileScope(id, s.library.ID, uint64(s.stat.Dev), s.stat.Ino)
}

func (s combinedSource) same(other combinedSource) bool {
	return s.path() == other.path() && s.scope() == other.scope() && sameReadIdentity(s.stat, other.stat)
}

func combinedCandidateMatch(path string) bool {
	parts := combinedPathParts(path)
	return len(parts) == 2 && parts[0] == "candidates"
}

func combinedStagedData(row media.Row) (*jsjson.Object, error) {
	text, ok := row["data"].Text()
	if !ok {
		return nil, api.ErrUnproven
	}
	value, err := jsjson.Parse(text)
	if err != nil {
		return nil, api.ErrUnproven
	}
	object, ok := value.(*jsjson.Object)
	if !ok {
		return nil, api.ErrUnproven
	}
	return object, nil
}

func (c *combinedRoutes) candidate(s *api.Scope, id string) (combinedSource, error) {
	if err := combinedAdmin(s); err != nil {
		return combinedSource{}, err
	}
	row, err := stagedCombined(s, "candidate", id, s.Now())
	if err != nil {
		return combinedSource{}, err
	}
	data, err := combinedStagedData(row)
	if err != nil {
		return combinedSource{}, err
	}
	if purpose, _ := data.Get("purpose"); vod.JSEqual(purpose, "conversion") {
		return combinedSource{}, api.Fail(404, combinedUnavailable)
	}
	return c.verifyCandidate(s, row)
}

func (c *combinedRoutes) verifyCandidate(s *api.Scope, row media.Row) (combinedSource, error) {
	library, err := c.stagedLibrary(row)
	if err != nil {
		return combinedSource{}, err
	}
	path := scanText(row, "path")
	var stat syscall.Stat_t
	if syscall.Lstat(path, &stat) != nil || stat.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return combinedSource{}, api.Fail(409, combinedMissing)
	}
	real, err := media.NewPointResolver(c.media, s).MediaPath(path)
	if err != nil || real != path {
		return combinedSource{}, api.Fail(409, combinedMissing)
	}
	identity := scanIdentityOf(stat)
	if !identity.matches(row) {
		return combinedSource{}, api.Fail(409, combinedChanged)
	}
	if stat.Nlink != 1 {
		return combinedSource{}, api.Fail(409, combinedLinked)
	}
	status, reason, err := combinedProvenance(s, path, identity)
	if err != nil {
		return combinedSource{}, err
	}
	if status != "" {
		return combinedSource{}, api.Fail(409, reason)
	}
	return combinedSource{row: row, library: library, stat: stat}, nil
}

type combinedProbe struct {
	kernel    *api.Kernel
	runner    *mediaproc.Runner
	claim     *api.Claim
	file      func(context.Context) (*os.File, error)
	maxOutput int
}

func (c *combinedRoutes) candidateProbe(r *api.Request, original combinedSource, claim *api.Claim) combinedProbe {
	return c.claimedProbe(r, original, claim, func(s *api.Scope) (combinedSource, error) {
		return c.candidate(s, scanText(original.row, "id"))
	})
}

func (c *combinedRoutes) claimedProbe(r *api.Request, original combinedSource, claim *api.Claim, recheck func(*api.Scope) (combinedSource, error)) combinedProbe {
	return combinedProbe{
		kernel: r.Kernel(),
		runner: c.runner,
		claim:  claim,
		file: func(ctx context.Context) (*os.File, error) {
			request := *r
			request.HTTP = request.HTTP.WithContext(ctx)
			var file *os.File
			err := request.Read(func(s *api.Scope) error {
				if err := claim.Check(s); err != nil {
					return err
				}
				current, err := recheck(s)
				if err != nil {
					return err
				}
				if !original.same(current) {
					return api.Fail(409, combinedChanged)
				}
				file, err = media.OpenForServing(c.media, s, media.LibraryFile(original.path()))
				if err != nil {
					return api.Fail(409, combinedMissing)
				}
				var info syscall.Stat_t
				if syscall.Fstat(int(file.Fd()), &info) != nil || !sameReadIdentity(original.stat, info) || info.Nlink != 1 {
					return api.Fail(409, combinedChanged)
				}
				return nil
			})
			if err != nil && file != nil {
				file.Close()
				file = nil
			}
			return file, err
		},
	}
}

func (p combinedProbe) run(ctx context.Context, timeout time.Duration, maxLines int, consume func([]byte) error, args ...string) (string, error) {
	ctx, cancel := p.kernel.WithCancellation(ctx, p.claim.Context())
	defer cancel()
	slot, err := p.runner.Acquire(ctx)
	if err != nil {
		return "", combinedProcessError(err)
	}
	defer slot.Release()
	file, err := p.file(ctx)
	if err != nil {
		return "", err
	}
	defer file.Close()
	argv := append(mediaproc.Args("-v", "error"), mediaproc.LocalProtocol(), mediaproc.LocalFormat())
	argv = append(argv, mediaproc.Args(args...)...)
	argv = append(argv, mediaproc.InputAt(0))
	maxOutput := p.maxOutput
	if maxOutput == 0 {
		maxOutput = 2_000_000
	}
	job := mediaproc.Job{Program: mediaproc.FFprobe, Args: argv, Inputs: []mediaproc.Input{mediaproc.Source(file)},
		Timeout: timeout, MaxOutput: maxOutput}
	if consume == nil {
		raw, err := p.runner.Run(ctx, slot, job)
		return raw, combinedProcessError(err)
	}
	chunks := make(chan []byte)
	job.Stream = chunks
	finished := make(chan error, 1)
	if !p.kernel.Go(func(context.Context) {
		_, err := p.runner.Run(ctx, slot, job)
		finished <- err
	}) {
		return "", api.Fail(409, "Inspection was cancelled.")
	}
	parseErr := combinedReadLines(chunks, maxLines, consume, cancel)
	runErr := <-finished
	if parseErr != nil {
		return "", parseErr
	}
	return "", combinedProcessError(runErr)
}

func combinedProcessError(err error) error {
	if err == nil {
		return nil
	}
	switch err.Error() {
	case mediaproc.MessageCancelled, mediaproc.MessageQueueCancelled, mediaproc.MessageStopping:
		return api.Fail(409, "Inspection was cancelled.")
	case mediaproc.MessageNotConverted:
		return api.Fail(409, combinedProbeFailed)
	case mediaproc.MessageTooSlow:
		return api.Fail(409, "Inspecting this file took too long. Lantern refuses rather than guessing its timeline.")
	case mediaproc.MessageOutputTooLarge:
		return api.Fail(409, "This file’s metadata is too large to inspect.")
	case "FFprobe is required for this playback mode.":
		return api.Fail(409, "FFprobe is required to inspect this file.")
	default:
		return err
	}
}

func combinedReadLines(chunks <-chan []byte, limit int, consume func([]byte) error, cancel func()) error {
	var pending []byte
	var failure error
	lines := 0
	for chunk := range chunks {
		if failure != nil {
			continue
		}
		for len(chunk) > 0 {
			before, rest, newline := bytes.Cut(chunk, []byte{'\n'})
			if len(pending)+len(before) > 65536 {
				failure = api.Fail(409, combinedProbeLong)
				cancel()
				break
			}
			pending = append(pending, before...)
			if !newline {
				break
			}
			lines++
			switch {
			case lines > limit:
				failure = api.Fail(409, combinedProbeLong)
			default:
				failure = consume(pending)
			}
			if failure != nil {
				cancel()
				break
			}
			pending = pending[:0]
			chunk = rest
		}
	}
	if failure == nil && len(pending) > 0 {
		failure = consume(pending)
	}
	return failure
}

func combinedRational(raw any) (int64, int64) {
	match := combinedRatio.FindStringSubmatch(api.JSString(raw))
	if match == nil {
		return 0, 0
	}
	n, _ := strconv.ParseInt(match[1], 10, 32)
	d, _ := strconv.ParseInt(match[2], 10, 32)
	return n, d
}

func combinedGridRefusal(reason string) error {
	return api.Fail(409, reason+" Lantern supports reviewed ranges only where exact frame boundaries can be proven.")
}

func combinedNumber(value any, key string) float64 {
	return api.Number(vod.Optional(value, key))
}

func combinedVideoMetadata(v any) (vod.ReviewedVideo, error) {
	n, d := combinedRational(vod.Optional(v, "r_frame_rate"))
	an, ad := combinedRational(vod.Optional(v, "avg_frame_rate"))
	tn, td := combinedRational(vod.Optional(v, "time_base"))
	if n <= 0 || d <= 0 || an <= 0 || ad <= 0 || tn <= 0 || td <= 0 || float64(n)*float64(ad) != float64(an)*float64(d) {
		return vod.ReviewedVideo{}, combinedGridRefusal("This video does not have a constant frame rate.")
	}
	if rate := float64(n) / float64(d); rate < 1 || rate > 60 {
		return vod.ReviewedVideo{}, combinedGridRefusal("This video’s frame rate is outside 1–60 fps.")
	}
	codec := api.JSString(vod.Optional(v, "codec_name"))
	field := vod.Optional(v, "field_order")
	if field != "progressive" && (field != nil || !slices.Contains([]string{"vp8", "vp9", "av1"}, codec)) {
		return vod.ReviewedVideo{}, combinedGridRefusal("This video is interlaced or its scan type is unknown.")
	}
	transfer := vod.Optional(v, "color_transfer")
	if transfer == "smpte2084" || transfer == "arib-std-b67" || vod.Optional(v, "color_primaries") == "bt2020" {
		return vod.ReviewedVideo{}, combinedGridRefusal("HDR or wide-gamut video is not supported for reviewed ranges.")
	}
	switch vod.Optional(v, "sample_aspect_ratio") {
	case nil, "1:1", "0:1", "N/A":
	default:
		return vod.ReviewedVideo{}, combinedGridRefusal("This video does not use square pixels.")
	}
	var rotation any
	sideData, _ := vod.Optional(v, "side_data_list").([]any)
	for _, side := range sideData {
		if rotation = vod.Optional(side, "rotation"); rotation != nil {
			break
		}
	}
	if !vod.Truthy(rotation) {
		rotation = vod.Optional(vod.Optional(v, "tags"), "rotate")
	}
	if vod.Truthy(api.Number(rotation)) {
		return vod.ReviewedVideo{}, combinedGridRefusal("Rotated video is not supported for reviewed ranges.")
	}
	w, h := combinedNumber(v, "width"), combinedNumber(v, "height")
	if !(w > 0 && h > 0) {
		return vod.ReviewedVideo{}, combinedGridRefusal("This video has no usable size.")
	}
	return vod.ReviewedVideo{Index: int(combinedNumber(v, "index")), Codec: codec, Width: int(w), Height: int(h),
		TBNum: tn, TBDen: td, FPSNum: n, FPSDen: d}, nil
}

func combinedMetadata(raw string) (vod.ReviewedTimeline, error) {
	if raw == "" {
		raw = "{}"
	}
	info, err := jsjson.Parse(jsstring.Decode([]byte(raw)))
	if err != nil {
		return vod.ReviewedTimeline{}, api.ErrUnproven
	}
	format := vod.Optional(info, "format")
	duration, start := combinedNumber(format, "duration"), combinedNumber(format, "start_time")
	if !(duration > 0) || duration > combinedMaxDuration {
		return vod.ReviewedTimeline{}, combinedGridRefusal("This file has no usable finite duration.")
	}
	if math.IsInf(start, 0) || math.IsNaN(start) {
		start = 0
	}
	t := vod.ReviewedTimeline{Version: 1, FormatStartUs: int64(vod.Round(start * 1e6)), Duration: duration,
		Audio: []vod.ReviewedAudio{}, Subtitles: []vod.ReviewedSubtitle{}}
	streams, _ := vod.Optional(info, "streams").([]any)
	var videos, audio []any
	for _, stream := range streams {
		switch vod.Optional(stream, "codec_type") {
		case "video":
			if !vod.Truthy(vod.Optional(vod.Optional(stream, "disposition"), "attached_pic")) {
				videos = append(videos, stream)
			}
		case "audio":
			audio = append(audio, stream)
		case "subtitle":
			codec := api.JSString(vod.Optional(stream, "codec_name"))
			t.Subtitles = append(t.Subtitles, vod.ReviewedSubtitle{Index: int(combinedNumber(stream, "index")), Codec: codec,
				Text: slices.Contains([]string{"subrip", "ass", "ssa", "webvtt", "mov_text", "text"}, codec)})
		}
	}
	if len(videos) != 1 {
		return t, combinedGridRefusal("This file needs exactly one video stream.")
	}
	t.Video, err = combinedVideoMetadata(videos[0])
	if err != nil {
		return t, err
	}
	if len(audio) == 0 {
		return t, combinedGridRefusal("This file has no audio stream.")
	}
	for _, stream := range audio {
		sampleRate, channels := combinedNumber(stream, "sample_rate"), combinedNumber(stream, "channels")
		tn, td := combinedRational(vod.Optional(stream, "time_base"))
		if !(sampleRate > 0 && channels > 0) || tn <= 0 || td <= 0 {
			return t, combinedGridRefusal("An audio stream has no usable sample rate, channels or clock.")
		}
		t.Audio = append(t.Audio, vod.ReviewedAudio{Index: int(combinedNumber(stream, "index")),
			Codec: api.JSString(vod.Optional(stream, "codec_name")), SampleRate: int(sampleRate), Channels: int(channels), TBNum: tn, TBDen: td})
	}
	return t, nil
}

func combinedTicks(t vod.ReviewedTimeline) float64 {
	v := t.Video
	return (float64(v.TBDen) * float64(v.FPSDen)) / (float64(v.TBNum) * float64(v.FPSNum))
}

func (p combinedProbe) timeline(ctx context.Context) (vod.ReviewedTimeline, error) {
	var pts []int64
	raw, err := p.run(ctx, 15*time.Second, 0, nil, "-show_streams", "-show_format", "-of", "json")
	if err != nil {
		return vod.ReviewedTimeline{}, err
	}
	t, err := combinedMetadata(raw)
	if err != nil {
		return t, err
	}
	_, err = p.run(ctx, 60*time.Second, combinedMaxFrames+1, func(line []byte) error {
		value, _, _ := strings.Cut(string(line), ",")
		value = jsstring.Trim(value)
		if value == "" {
			return nil
		}
		parsed, err := strconv.ParseInt(value, 10, 64)
		if err != nil || !combinedPTS.MatchString(value) {
			return combinedGridRefusal("Some video frames have no presentation time.")
		}
		pts = append(pts, parsed)
		return nil
	}, "-select_streams", strconv.Itoa(t.Video.Index), "-show_entries", "packet=pts", "-of", "csv=p=0")
	if err != nil {
		return t, err
	}
	if len(pts) == 0 {
		return t, combinedGridRefusal("This video has no frames.")
	}
	slices.Sort(pts)
	ticks := combinedTicks(t)
	for k, at := range pts {
		if math.Abs(float64(at)-(float64(pts[0])+float64(k)*ticks)) > math.Max(1, ticks*.01) {
			return t, combinedGridRefusal("The video clock has gaps, duplicates or a variable frame rate.")
		}
	}
	t.Video.OriginPts, t.Video.Frames = pts[0], len(pts)
	for i := range t.Audio {
		if err := p.audio(ctx, &t.Audio[i]); err != nil {
			return t, err
		}
	}
	encoded, err := jsjson.Marshal(t)
	if err != nil {
		return t, err
	}
	if _, err = vod.ReadReviewedTimeline(encoded); errors.Is(err, vod.ErrPlan) {
		return t, api.ErrUnproven
	}
	return t, err
}

func (p combinedProbe) audio(ctx context.Context, stream *vod.ReviewedAudio) error {
	first, broken := true, false
	slack := math.Max(1, math.Ceil(float64(stream.TBDen)/float64(stream.TBNum)/1000))
	_, err := p.run(ctx, 60*time.Second, 1500000, func(line []byte) error {
		value, tail, _ := strings.Cut(string(line), ",")
		length, _, _ := strings.Cut(tail, ",")
		value, length = jsstring.Trim(value), jsstring.Trim(length)
		if value == "" {
			return nil
		}
		at, atErr := strconv.ParseInt(value, 10, 64)
		packet, packetErr := strconv.ParseInt(length, 10, 64)
		if atErr != nil || packetErr != nil || !combinedPTS.MatchString(value) || !combinedPacketDuration.MatchString(length) ||
			packet > 0 && at > math.MaxInt64-packet {
			broken = true
			return nil
		}
		if first {
			stream.StartPts = at
			first = false
		} else if math.Abs(float64(at)-float64(stream.EndPts)) > slack {
			broken = true
		}
		stream.EndPts = at + packet
		return nil
	}, "-select_streams", strconv.Itoa(stream.Index), "-show_entries", "packet=pts,duration", "-of", "csv=p=0")
	if err != nil {
		return err
	}
	if first || broken {
		return combinedGridRefusal("An audio stream has gaps or missing timestamps.")
	}
	return nil
}
