package routes

import (
	"cmp"
	"context"
	"fmt"
	"io"
	"math"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"lantern/internal/api"
	"lantern/internal/dvr"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
)

var trimOutputName = regexp.MustCompile(`^s[0-9]+_[0-9]{5}\.ts$`)
var trimLanguage = regexp.MustCompile(`^[a-z]{2,3}$`)

type trimPart struct {
	name     string
	text     []byte
	duration float64
	size     int64
	hash     string
}

type trimTrackOutput struct {
	dvr.Track
	parts []trimPart
}

type trimEncoded struct {
	tracks []trimTrackOutput
	out    *os.Root
	frames int
}

func (e trimEncoded) close() {
	if e.out != nil {
		e.out.Close()
	}
}

func (p trimPart) bytes(out *os.Root) ([]byte, error) {
	if p.name == "" {
		return p.text, nil
	}
	file, err := out.Open(p.name)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	size, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !size.Mode().IsRegular() || size.Size() != p.size {
		return nil, api.Fail(503, "Unexpected encoder output.")
	}
	bytes, err := io.ReadAll(io.LimitReader(file, media.ArchiveAssetLimit+1))
	if int64(len(bytes)) != p.size {
		return nil, api.Fail(503, "Unexpected encoder output.")
	}
	return bytes, err
}

func (t *dvrTrim) encodeTrim(ctx context.Context, claim *api.Claim, w trimWork, plan trimPlan, phase func(string, string) error, progress func(float64)) (trimEncoded, error) {
	encoded := trimEncoded{}
	if err := phase("reconstructing", "Reading the private archive."); err != nil {
		return encoded, err
	}
	free, err := trimFreeBytes(w.root)
	if err != nil {
		return encoded, err
	}
	if free < plan.sourceBytes+plan.preview.EstimatedBytes*2+256*1048576 {
		return encoded, api.Fail(507, "There is not enough free disk space for this trim. Nothing was saved.")
	}
	inspect := trimInspection{trim: t, ctx: ctx, work: w.root, claim: claim, budget: t.trimSourceBudget()}
	video, err := inspect.combine(plan.windows[plan.top], "video.src")
	if err != nil {
		return encoded, err
	}
	defer video.File.Close()
	inputs := []mediaproc.RecordingTrimInput{video}
	for i, audio := range plan.audio {
		input, err := inspect.combine(plan.windows[audio.track], fmt.Sprintf("audio-%d.src", i))
		if err != nil {
			return encoded, err
		}
		defer input.File.Close()
		inputs = append(inputs, input)
	}
	subs, err := inspect.trimSubtitles(plan)
	if err != nil {
		return encoded, err
	}
	if err := inspect.checkAudioCoverage(plan, inputs[1:]); err != nil {
		return encoded, err
	}
	if err := phase("verifying", "Counting the reviewed frames."); err != nil {
		return encoded, err
	}
	expected, err := inspect.packetCount(video, trimRound(plan.from/plan.timeBase), trimRound(plan.to/plan.timeBase))
	if err != nil {
		return encoded, err
	}
	if expected < 1 {
		return encoded, api.Fail(422, "The reviewed range has no frames.")
	}
	if err := phase("encoding", "Re-encoding the reviewed frames."); err != nil {
		return encoded, err
	}
	if err := w.root.Mkdir("out", 0700); err != nil {
		return encoded, err
	}
	out, err := w.root.OpenRoot("out")
	if err != nil {
		return encoded, err
	}
	encoded.out = out
	directory, err := out.Open(".")
	if err != nil {
		return encoded, err
	}
	defer directory.Close()
	before, after, count := plan.trimArguments()
	timeout := time.Duration(min(12*3600, 600+plan.preview.Duration*10) * float64(time.Second))
	job := mediaproc.EncodeRecordingTrim(inputs, directory, before, after, timeout)
	if err := t.runTrimEncode(ctx, job, plan.preview.Duration, progress); err != nil {
		return encoded, err
	}
	if err := phase("verifying", "Verifying the new copy frame by frame."); err != nil {
		return encoded, err
	}
	segments, err := loadTrimSegments(out, count)
	if err != nil {
		return encoded, err
	}
	verified, err := verifyTrimOutput(&inspect, out, plan, segments[0], expected)
	if err != nil {
		return encoded, err
	}
	encoded.tracks, err = trimOutputTracks(plan, segments, subs, verified)
	encoded.frames = expected
	return encoded, err
}

func (t *dvrTrim) runTrimEncode(ctx context.Context, job mediaproc.Job, duration float64, progress func(float64)) error {
	stream := make(chan []byte, 8)
	job.Stream = stream
	done := make(chan struct{})
	if !t.kernel.Go(func(context.Context) {
		defer close(done)
		var pending string
		last := time.Time{}
		for chunk := range stream {
			pending += string(chunk)
			for {
				line, rest, found := strings.Cut(pending, "\n")
				if !found {
					break
				}
				pending = rest
				if value, ok := strings.CutPrefix(line, "out_time_us="); ok && time.Since(last) >= time.Second {
					if n, err := strconv.ParseUint(strings.TrimSpace(value), 10, 64); err == nil {
						last = time.Now()
						progress(min(0.99, float64(n)/1e6/duration))
					}
				}
			}
			if len(pending) > 65536 {
				pending = ""
			}
		}
	}) {
		return api.Fail(499, "The trim was cancelled.")
	}
	_, err := t.runTrimProcess(ctx, job)
	<-done
	return err
}

func (i *trimInspection) checkAudioCoverage(p trimPlan, inputs []mediaproc.RecordingTrimInput) error {
	start, end := float64(p.preview.Start.pts)*p.timeBase, float64(p.preview.End.pts)*p.timeBase
	for index, a := range p.audio {
		info, err := i.probe(inputs[index], trimStreamFields)
		if err != nil {
			return err
		}
		from := info.Format.Start
		audio := streamsOfKind(info.Streams, "audio")
		if len(audio) > 0 && audio[0].Start != "" {
			from = audio[0].Start
		}
		startAt, err := strconv.ParseFloat(from, 64)
		duration, durationErr := strconv.ParseFloat(info.Format.Duration, 64)
		if err != nil || math.IsNaN(startAt) || math.IsInf(startAt, 0) || startAt > start+1 || durationErr == nil && startAt+duration < end-1 {
			return api.Fail(422, "Audio track “"+trimTrackLabel(a.track)+"” does not cover the reviewed range.")
		}
	}
	return nil
}

func (p trimPlan) trimArguments() ([]string, []string, int) {
	before := []string{"-nostdin", "-nostats", "-progress", "pipe:1", "-threads", "2", "-filter_threads", "1", "-filter_complex_threads", "1", "-copyts"}
	start := jsjson.FormatFixed(float64(p.preview.Start.pts)*p.timeBase, 9)
	end := jsjson.FormatFixed(float64(p.preview.End.pts)*p.timeBase, 9)
	duration := jsjson.FormatFixed(p.preview.Duration, 6)
	audioChain := func(label string) string {
		return "atrim=start=" + start + ":end=" + end + ",asetpts=PTS-" + start + "/TB,aresample=async=1:first_pts=0,apad=whole_dur=" + duration + ",atrim=end=" + duration + "[" + label + "]"
	}
	graph := []string{"[0:v:0]trim=start=" + jsjson.FormatFixed(p.from, 9) + ":end=" + jsjson.FormatFixed(p.to, 9) + ",setpts=PTS-" + start + "/TB,format=yuv420p[v]"}
	maps := []string{"-map", "[v]"}
	streamMap := []string{"v:0"}
	if p.mux != nil {
		graph = append(graph, "[0:a:0]"+audioChain("m"))
		maps = append(maps, "-map", "[m]")
		streamMap[0] = "v:0,a:0"
	}
	for i := range p.audio {
		label := "a" + strconv.Itoa(i)
		graph = append(graph, fmt.Sprintf("[%d:a:0]%s", i+1, audioChain(label)))
		maps = append(maps, "-map", "["+label+"]")
		streamMap = append(streamMap, "a:"+strconv.Itoa(i))
	}
	after := append([]string{"-filter_complex", strings.Join(graph, ";")}, maps...)
	after = append(after, "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-maxrate", "30M", "-bufsize", "60M",
		"-profile:v", "high", "-pix_fmt", "yuv420p", "-threads:v", "2", "-fps_mode:v", "passthrough",
		"-force_key_frames", "expr:gte(t,n_forced*4)", "-sc_threshold", "0", "-map_metadata", "-1", "-sn", "-dn")
	for index, stream := range p.audioStreams() {
		spec := ":a:" + strconv.Itoa(index)
		after = append(after, "-c"+spec, "aac", "-b"+spec, strconv.Itoa(trimAudioBitrate(stream.Channels)),
			"-ac"+spec, strconv.Itoa(stream.Channels))
		if stream.Tags.Language != nil && trimLanguage.MatchString(*stream.Tags.Language) {
			after = append(after, "-metadata:s"+spec, "language="+*stream.Tags.Language)
		}
	}
	after = append(after, "-f", "hls", "-hls_time", "4", "-hls_playlist_type", "vod", "-hls_list_size", "0",
		"-hls_segment_type", "mpegts", "-hls_flags", "independent_segments", "-var_stream_map", strings.Join(streamMap, " "))
	return before, after, len(streamMap)
}

func loadTrimSegments(out *os.Root, size int) ([][]trimPart, error) {
	segments := make([][]trimPart, size)
	for index := range segments {
		name := fmt.Sprintf("p%d.m3u8", index)
		file, err := out.Open(name)
		if err != nil {
			return nil, err
		}
		bytes, err := io.ReadAll(io.LimitReader(file, 4<<20))
		file.Close()
		if err != nil {
			return nil, err
		}
		parts, ended, err := dvr.Parts(jsstring.Decode(bytes))
		if err != nil {
			return nil, err
		}
		if !ended || len(parts) == 0 {
			return nil, api.Fail(503, "The encoder did not finish the copy.")
		}
		for _, part := range parts {
			if !trimOutputName.MatchString(part.URI) {
				return nil, api.Fail(503, "Unexpected encoder output.")
			}
			info, err := out.Lstat(part.URI)
			if err != nil || !info.Mode().IsRegular() || info.Size() > media.ArchiveAssetLimit {
				return nil, api.Fail(503, "A copy segment is too large for the archive. Nothing was saved.")
			}
			segments[index] = append(segments[index], trimPart{name: part.URI, duration: part.Duration, size: info.Size()})
		}
	}
	return segments, nil
}

func verifyTrimOutput(i *trimInspection, out *os.Root, plan trimPlan, video []trimPart, expected int) (trimStream, error) {
	result := trimStream{}
	file, err := i.work.OpenFile("verify.ts", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return result, err
	}
	defer file.Close()
	for _, part := range video {
		bytes, err := part.bytes(out)
		if err != nil {
			return result, err
		}
		if _, err := file.Write(bytes); err != nil {
			return result, err
		}
	}
	read, err := i.work.Open("verify.ts")
	if err != nil {
		return result, err
	}
	defer read.Close()
	verify := mediaproc.RecordingTrimInput{File: read, Format: "mpegts"}
	info, err := i.probe(verify, trimStreamFields)
	if err != nil {
		return result, err
	}
	streams := streamsOfKind(info.Streams, "video")
	if len(streams) == 0 || streams[0].Width != plan.video.Width || streams[0].Height != plan.video.Height {
		return result, api.Fail(503, "The copy does not have the source resolution. Nothing was saved.")
	}
	produced, err := i.packetCount(verify, math.Inf(-1), math.Inf(1))
	if err == nil && produced != expected {
		err = api.Fail(503, fmt.Sprintf("The copy has %d frames instead of the reviewed %d. Nothing was saved.", produced, expected))
	}
	return streams[0], err
}

func trimOutputTracks(plan trimPlan, segments [][]trimPart, subtitles []trimSubtitleTrack, verified trimStream) ([]trimTrackOutput, error) {
	out := make([]trimTrackOutput, 0, len(plan.audio)+len(subtitles)+1)
	attributes := func(track *trimTrack, keys ...string) *jsjson.Object {
		result := jsjson.NewObject()
		for _, key := range keys {
			if value, found := track.attrs[key]; found {
				result.Set(key, value)
			}
		}
		return result
	}
	for i, a := range plan.audio {
		out = append(out, trimTrackOutput{
			Track: dvr.Track{Kind: "audio", Attributes: attributes(a.track, "TYPE", "GROUP-ID", "NAME", "LANGUAGE", "CHANNELS", "CHARACTERISTICS", "DEFAULT", "AUTOSELECT")},
			parts: segments[i+1],
		})
	}
	for _, sub := range subtitles {
		parts, err := renderTrimSubtitle(sub, plan.preview.Duration, verified.StartPTS)
		if err != nil {
			return nil, err
		}
		out = append(out, trimTrackOutput{
			Track: dvr.Track{Kind: "subtitle", Attributes: attributes(sub.track, "TYPE", "GROUP-ID", "NAME", "LANGUAGE", "CHARACTERISTICS", "DEFAULT", "AUTOSELECT", "FORCED")},
			parts: parts,
		})
	}
	stats := func(parts []trimPart) (peak, average float64) {
		var totalBytes int64
		var duration float64
		for _, part := range parts {
			peak = max(peak, float64(part.size*8)/max(part.duration, 0.5))
			totalBytes += part.size
			duration += part.duration
		}
		return peak, float64(totalBytes*8) / max(duration, 0.5)
	}
	audioPeak, audioAvg := 0.0, 0.0
	for _, track := range segments[1:] {
		peak, avg := stats(track)
		audioPeak, audioAvg = max(audioPeak, peak), max(audioAvg, avg)
	}
	peak, avg := stats(segments[0])
	profile := "42"
	if strings.HasPrefix(verified.Profile, "High") {
		profile = "64"
	} else if strings.Contains(verified.Profile, "Main") {
		profile = "4d"
	}
	level := verified.Level
	if level <= 0 {
		level = 40
	}
	codecs := fmt.Sprintf("avc1.%s00%02x", profile, level)
	if plan.mux != nil || len(plan.audio) > 0 {
		codecs += ",mp4a.40.2"
	}
	video := jsjson.NewObject()
	video.Set("BANDWIDTH", strconv.FormatInt(int64(math.Ceil(peak+audioPeak)), 10))
	video.Set("AVERAGE-BANDWIDTH", strconv.FormatInt(int64(math.Ceil(avg+audioAvg)), 10))
	video.Set("CODECS", codecs)
	video.Set("RESOLUTION", fmt.Sprintf("%dx%d", plan.video.Width, plan.video.Height))
	video.Set("FRAME-RATE", jsjson.FormatFixed(plan.fps, 3))
	for _, key := range []string{"AUDIO", "SUBTITLES"} {
		if value, found := plan.top.attrs[key]; found {
			video.Set(key, value)
		}
	}
	if plan.top.attrs["VIDEO-RANGE"] != "" {
		video.Set("VIDEO-RANGE", "SDR")
	}
	if plan.top.attrs["CLOSED-CAPTIONS"] == "NONE" {
		video.Set("CLOSED-CAPTIONS", "NONE")
	}
	return append(out, trimTrackOutput{Track: dvr.Track{Kind: "video", Attributes: video}, parts: segments[0]}), nil
}

type trimCue struct {
	id, settings, text string
	start, end         float64
}

type trimSubtitleTrack struct {
	track  *trimTrack
	styles []string
	cues   []trimCue
}

var trimVTTHeader = regexp.MustCompile(`^WEBVTT(?:[ \t][^\n]*)?(?:\n|$)`)
var trimVTTBlocks = regexp.MustCompile(`\n{2,}`)
var trimVTTStamp = regexp.MustCompile(`^(?:([0-9]+):)?([0-9]{2}):([0-9]{2})\.([0-9]{3})$`)
var trimVTTTiming = regexp.MustCompile(`^(\S+)[ \t]+-->[ \t]+(\S+)(.*)$`)
var trimVTTLocal = regexp.MustCompile(`LOCAL:([0-9:.]+)`)
var trimVTTMPEG = regexp.MustCompile(`MPEGTS:([0-9]+)`)
var trimVTTNote = regexp.MustCompile(`^NOTE(?:\s|$)`)
var trimVTTStyle = regexp.MustCompile(`^(?:STYLE|REGION)(?:\s|$)`)

func parseTrimVTTTime(value string) float64 {
	m := trimVTTStamp.FindStringSubmatch(value)
	if m == nil {
		return math.NaN()
	}
	return api.Number(m[1])*3600 + api.Number(m[2])*60 + api.Number(m[3]) + api.Number(m[4])/1000
}

func parseTrimVTT(raw []byte) ([]string, []trimCue, error) {
	text := strings.NewReplacer("\r\n", "\n", "\r", "\n").Replace(jsstring.DecodeStrippingBOM(raw))
	if !trimVTTHeader.MatchString(text) {
		return nil, nil, api.Fail(422, "Only WebVTT text subtitles can be kept in a trimmed copy.")
	}
	blocks := trimVTTBlocks.Split(text, -1)
	offset := 0.0
	for line := range strings.SplitSeq(blocks[0], "\n") {
		if !strings.HasPrefix(line, "X-TIMESTAMP-MAP=") {
			continue
		}
		ts, local := trimVTTMPEG.FindStringSubmatch(line), trimVTTLocal.FindStringSubmatch(line)
		if ts == nil || local == nil || math.IsNaN(parseTrimVTTTime(local[1])) {
			return nil, nil, api.Fail(422, "A subtitle segment has an invalid timestamp map.")
		}
		offset = api.Number(ts[1])/90000 - parseTrimVTTTime(local[1])
		break
	}
	var styles []string
	var cues []trimCue
	for _, block := range blocks[1:] {
		lines := strings.Split(strings.TrimSuffix(block, "\n"), "\n")
		if jsstring.Trim(strings.Join(lines, "")) == "" || trimVTTNote.MatchString(lines[0]) {
			continue
		}
		if trimVTTStyle.MatchString(lines[0]) {
			styles = append(styles, strings.Join(lines, "\n"))
			continue
		}
		i, id := 0, ""
		if !strings.Contains(lines[0], "-->") {
			i, id = 1, lines[0]
		}
		if len(lines) <= i {
			return nil, nil, api.Fail(422, "A subtitle segment contains an invalid cue.")
		}
		m := trimVTTTiming.FindStringSubmatch(lines[i])
		if m == nil {
			return nil, nil, api.Fail(422, "A subtitle segment contains an invalid cue.")
		}
		start, end := parseTrimVTTTime(m[1]), parseTrimVTTTime(m[2])
		if math.IsNaN(start) || math.IsNaN(end) || end < start {
			return nil, nil, api.Fail(422, "A subtitle segment contains an invalid cue time.")
		}
		cues = append(cues, trimCue{id: id, settings: jsstring.Trim(m[3]), text: strings.Join(lines[i+1:], "\n"), start: start + offset, end: end + offset})
	}
	return styles, cues, nil
}

func (i *trimInspection) trimSubtitles(p trimPlan) ([]trimSubtitleTrack, error) {
	var tracks []trimSubtitleTrack
	for _, track := range p.subs {
		result := trimSubtitleTrack{track: track}
		seen := make(map[[4]string]bool)
		for _, row := range p.windows[track] {
			raw, err := i.fragment(row)
			if err != nil {
				return nil, err
			}
			styles, cues, err := parseTrimVTT(raw)
			if err != nil {
				return nil, err
			}
			for _, style := range styles {
				if !slices.Contains(result.styles, style) {
					result.styles = append(result.styles, style)
				}
			}
			for _, cue := range cues {
				cue.start = p.offset + (cue.start - float64(p.basePTS)*p.timeBase) - p.preview.Start.Time
				cue.end = p.offset + (cue.end - float64(p.basePTS)*p.timeBase) - p.preview.Start.Time
				if cue.end <= 0 || cue.start >= p.preview.Duration {
					continue
				}
				cue.start, cue.end = max(0, cue.start), min(p.preview.Duration, cue.end)
				key := [4]string{jsjson.FormatFixed(cue.start, 3), jsjson.FormatFixed(cue.end, 3), cue.settings, cue.text}
				if !seen[key] {
					seen[key] = true
					result.cues = append(result.cues, cue)
				}
			}
		}
		if len(result.styles) > 8 {
			return nil, api.Fail(422, "A subtitle track has too many style blocks.")
		}
		slices.SortStableFunc(result.cues, func(a, b trimCue) int { return cmp.Or(cmp.Compare(a.start, b.start), cmp.Compare(a.end, b.end)) })
		tracks = append(tracks, result)
	}
	return tracks, nil
}

func renderTrimSubtitle(sub trimSubtitleTrack, duration float64, firstPTS int64) ([]trimPart, error) {
	windows := max(1, int(math.Ceil(duration/300-1e-9)))
	result := make([]trimPart, 0, windows)
	for index := range windows {
		from := float64(index * 300)
		to := min(duration, from+300)
		var body strings.Builder
		fmt.Fprintf(&body, "WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:%d,LOCAL:00:00:00.000\n\n", firstPTS)
		for _, style := range sub.styles {
			body.WriteString(style + "\n\n")
		}
		for _, cue := range sub.cues {
			if cue.start >= to || cue.end <= from {
				continue
			}
			if cue.id != "" {
				body.WriteString(cue.id + "\n")
			}
			body.WriteString(trimVTTTime(cue.start) + " --> " + trimVTTTime(cue.end))
			if cue.settings != "" {
				body.WriteString(" " + cue.settings)
			}
			body.WriteString("\n" + cue.text + "\n\n")
			if body.Len() > media.ArchiveAssetLimit {
				return nil, api.Fail(422, "A subtitle track is too large.")
			}
		}
		if body.Len() > media.ArchiveAssetLimit {
			return nil, api.Fail(422, "A subtitle track is too large.")
		}
		result = append(result, trimPart{text: []byte(body.String()), duration: to - from, size: int64(body.Len())})
	}
	return result, nil
}

func trimVTTTime(seconds float64) string {
	ms := int64(max(0, trimRound(seconds*1000)))
	return fmt.Sprintf("%02d:%02d:%02d.%03d", ms/3600000, (ms%3600000)/60000, (ms%60000)/1000, ms%1000)
}
