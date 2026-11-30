package routes

import (
	"cmp"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
)

type trimStream struct {
	Kind        string `json:"codec_type"`
	Codec       string `json:"codec_name"`
	Profile     string `json:"profile"`
	Pixel       string `json:"pix_fmt"`
	Width       int    `json:"width"`
	Height      int    `json:"height"`
	FieldOrder  string `json:"field_order"`
	Transfer    string `json:"color_transfer"`
	AverageRate string `json:"avg_frame_rate"`
	Rate        string `json:"r_frame_rate"`
	Channels    int    `json:"channels"`
	Captions    int    `json:"closed_captions"`
	TimeBase    string `json:"time_base"`
	StartPTS    int64  `json:"start_pts"`
	Start       string `json:"start_time"`
	Level       int    `json:"level"`
	Tags        struct {
		Language *string `json:"language"`
	} `json:"tags"`
}

type trimProbe struct {
	Streams []trimStream `json:"streams"`
	Format  struct {
		Start    string `json:"start_time"`
		Duration string `json:"duration"`
	} `json:"format"`
}

type trimFrame struct {
	pts int64
	key bool
}

type trimBoundary struct {
	Time    float64 `json:"time"`
	Frame   int64   `json:"frame"`
	Section int     `json:"section"`
	pts     int64
}

type trimEnd struct {
	trimBoundary
	EndOfRecording bool `json:"endOfRecording"`
}

type trimRange struct {
	Start float64 `json:"start"`
	End   float64 `json:"end"`
}

type trimDescription struct {
	Kind            string  `json:"kind"`
	Name            string  `json:"name"`
	Language        *string `json:"language"`
	Characteristics *string `json:"characteristics"`
	Action          string  `json:"action"`
	Detail          string  `json:"detail"`
}

type trimOutputVideo struct {
	Width  int     `json:"width"`
	Height int     `json:"height"`
	FPS    float64 `json:"frameRate"`
	Codec  string  `json:"codec"`
	Range  string  `json:"range"`
}

type trimPreviewDTO struct {
	ID             string            `json:"recordingId"`
	Revision       string            `json:"sourceRevision"`
	Title          string            `json:"copyTitle"`
	Requested      trimRange         `json:"requested"`
	Start          trimBoundary      `json:"start"`
	End            trimEnd           `json:"end"`
	Duration       float64           `json:"duration"`
	FrameDuration  float64           `json:"frameDuration"`
	FrameEstimate  int64             `json:"approximateFrames"`
	Video          trimOutputVideo   `json:"video"`
	Tracks         []trimDescription `json:"tracks"`
	Notes          []string          `json:"notes"`
	EstimatedBytes int64             `json:"estimatedBytes"`
	AvailableBytes *int64            `json:"availableBytes"`
	Confirmation   string            `json:"confirmation"`
	Existing       any               `json:"existingCopyId"`
}

type trimOmitted struct {
	track  *trimTrack
	action string
}

type trimAudio struct {
	track  *trimTrack
	stream trimStream
}

type trimPlan struct {
	preview trimPreviewDTO
	source  trimSource
	top     *trimTrack
	video   trimStream
	mux     *trimStream
	audio   []trimAudio
	subs    []*trimTrack
	omitted []trimOmitted
	data    bool

	windows     map[*trimTrack][]media.Row
	section     int
	offset      float64
	basePTS     int64
	timeBase    float64
	fps         float64
	from, to    float64
	wallStart   *float64
	sourceBytes int64
	rangeKey    string
}

type trimInspection struct {
	trim   *dvrTrim
	ctx    context.Context
	claim  *api.Claim
	work   *os.Root
	budget int64
	index  int
}

func (i *trimInspection) piece(rows []media.Row) (mediaproc.RecordingTrimInput, error) {
	name := fmt.Sprintf("probe-%d.bin", i.index)
	i.index++
	return i.combine(rows, name)
}

var trimIV = regexp.MustCompile(`^0x[0-9a-fA-F]{1,32}$`)
var trimContainers = []string{"ftyp", "styp", "moof", "moov", "sidx"}

func trimContainer(data []byte) string {
	if len(data) > 0 && data[0] == 0x47 && (len(data) < 189 || data[188] == 0x47) {
		return "mpegts"
	}
	if len(data) >= 8 && slices.Contains(trimContainers, string(data[4:8])) {
		return "mov"
	}
	text := strings.TrimPrefix(string(data[:min(len(data), 16)]), "\ufeff")
	if strings.HasPrefix(text, "WEBVTT") && (len(text) == 6 || strings.ContainsRune(" \t\r\n\f\v", rune(text[6]))) {
		return "webvtt"
	}
	return ""
}

func (i *trimInspection) fragment(row media.Row) ([]byte, error) {
	data, err := i.trim.archiveBytes(i.ctx, i.claim, row["asset"].JS())
	if err != nil || !row["key_asset"].Truthy() {
		return data, err
	}
	key, err := i.trim.archiveBytes(i.ctx, i.claim, row["key_asset"].JS())
	if err != nil {
		return nil, err
	}
	iv := tunerRowText(row, "iv")
	if len(key) != 16 || !trimIV.MatchString(iv) {
		return nil, api.Fail(422, "A recording key in this archive is invalid.")
	}
	raw, _ := hex.DecodeString(strings.Repeat("0", 34-len(iv)) + iv[2:])
	return decryptTrimFragment(key, raw, data)
}

func decryptTrimFragment(key, iv, data []byte) ([]byte, error) {
	bad := api.Fail(422, "An encrypted recording fragment could not be decrypted.")
	if len(data) == 0 || len(data)%aes.BlockSize != 0 {
		return nil, bad
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, bad
	}
	cipher.NewCBCDecrypter(block, iv).CryptBlocks(data, data)
	pad := int(data[len(data)-1])
	if pad == 0 || pad > aes.BlockSize {
		return nil, bad
	}
	for _, b := range data[len(data)-pad:] {
		if int(b) != pad {
			return nil, bad
		}
	}
	return data[:len(data)-pad], nil
}

func (i *trimInspection) combine(rows []media.Row, name string) (mediaproc.RecordingTrimInput, error) {
	out := mediaproc.RecordingTrimInput{}
	file, err := i.work.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return out, err
	}
	defer file.Close()
	var init any
	for n, row := range rows {
		if i.ctx.Err() != nil {
			return out, api.Fail(499, "The trim was cancelled.")
		}
		if n > 0 && init != row["init_asset"].JS() {
			return out, api.Fail(422, "This recording changes its initialization data without a capture break.")
		}
		data, err := i.fragment(row)
		if err != nil {
			return out, err
		}
		kind := trimContainer(data)
		if kind != "mpegts" && kind != "mov" {
			return out, api.Fail(422, "This recording uses a media container that trimming does not support (packed audio or an unknown format).")
		}
		if out.Format != "" && out.Format != kind {
			return out, api.Fail(422, "This recording mixes media containers in a track.")
		}
		out.Format = kind
		if n == 0 {
			init = row["init_asset"].JS()
			if init != nil {
				bytes, err := i.trim.archiveBytes(i.ctx, i.claim, init)
				if err != nil {
					return out, err
				}
				if _, err := file.Write(bytes); err != nil {
					return out, err
				}
			}
		}
		if kind == "mov" && init == nil && string(data[4:8]) != "ftyp" && string(data[4:8]) != "moov" {
			return out, api.Fail(422, "A fragmented MP4 recording track has no initialization data.")
		}
		i.budget -= int64(len(data))
		if i.budget < 0 {
			return out, api.Fail(413, "This range needs more temporary space than Lantern allows for one trim.")
		}
		if _, err := file.Write(data); err != nil {
			return out, err
		}
	}
	if out.Format == "" {
		return out, api.Fail(422, "This range has no media.")
	}
	if err := file.Sync(); err != nil {
		return out, err
	}
	out.File, err = i.work.Open(name)
	return out, err
}

const trimStreamFields = "stream=index,codec_type,codec_name,profile,pix_fmt,width,height,field_order,color_transfer,color_primaries,avg_frame_rate,r_frame_rate,channels,sample_rate,closed_captions,time_base,start_pts,start_time,duration:stream_tags=language:format=start_time,duration"

func (i *trimInspection) probe(input mediaproc.RecordingTrimInput, fields string) (trimProbe, error) {
	var out trimProbe
	raw, err := i.trim.runTrimProcess(i.ctx, mediaproc.ProbeRecordingTrim(input, []string{"-show_entries", fields, "-of", "json"}, time.Minute, 4_000_000))
	if err != nil {
		return out, err
	}
	return out, json.Unmarshal([]byte(raw), &out)
}

func (i *trimInspection) frames(rows []media.Row) ([]trimFrame, error) {
	source, err := i.piece(rows)
	if err != nil {
		return nil, err
	}
	defer source.File.Close()
	raw, err := i.trim.runTrimProcess(i.ctx, mediaproc.ProbeRecordingTrim(source,
		[]string{"-select_streams", "v:0", "-show_entries", "frame=best_effort_timestamp,key_frame", "-of", "csv=p=0"}, 2*time.Minute, 16<<20))
	if err != nil {
		return nil, err
	}
	frames := make([]trimFrame, 0)
	for line := range strings.SplitSeq(raw, "\n") {
		fields := strings.Split(strings.TrimSpace(line), ",")
		if len(fields) >= 2 && len(frames) < 200000 {
			pts, err := strconv.ParseInt(fields[1], 10, 64)
			if err == nil {
				frames = append(frames, trimFrame{pts, fields[0] == "1"})
			}
		}
	}
	slices.SortStableFunc(frames, func(a, b trimFrame) int { return cmp.Compare(a.pts, b.pts) })
	start := slices.IndexFunc(frames, func(f trimFrame) bool { return f.key })
	if start < 0 {
		return nil, nil
	}
	for start > 0 && frames[start-1].pts == frames[start].pts {
		start--
	}
	return frames[start:], nil
}

func (i *trimInspection) packetCount(input mediaproc.RecordingTrimInput, from, to float64) (int, error) {
	raw, err := i.trim.runTrimProcess(i.ctx, mediaproc.ProbeRecordingTrim(input,
		[]string{"-select_streams", "v:0", "-show_entries", "packet=pts", "-of", "csv=p=0"}, 10*time.Minute, 64<<20))
	if err != nil {
		return 0, err
	}
	count := 0
	for line := range strings.SplitSeq(raw, "\n") {
		token, _, _ := strings.Cut(line, ",")
		n, err := strconv.ParseInt(strings.TrimSpace(token), 10, 64)
		if err == nil && float64(n) >= from && float64(n) < to {
			count++
		}
	}
	return count, nil
}

func (t *dvrTrim) analyseTrim(ctx context.Context, claim *api.Claim, source trimSource, work *os.Root, requested trimRange) (trimPlan, error) {
	plan := trimPlan{source: source, windows: make(map[*trimTrack][]media.Row)}
	plan.preview = trimPreviewDTO{ID: tunerRowText(source.row, "id"), Revision: source.revision, Requested: requested}
	if requested.Start < 0 || requested.End <= requested.Start || math.IsInf(requested.End, 0) || math.IsNaN(requested.End) {
		return plan, api.Fail(400, "Choose a start before the end.")
	}
	inspect := trimInspection{trim: t, ctx: ctx, claim: claim, work: work, budget: t.trimSourceBudget()}
	if err := plan.classifyTrimTracks(&inspect); err != nil {
		return plan, err
	}
	if err := plan.trimBoundaries(&inspect); err != nil {
		return plan, err
	}
	if err := plan.trimWindows(&inspect); err != nil {
		return plan, err
	}
	err := plan.describeTrim()
	return plan, err
}

func streamsOfKind(streams []trimStream, kind string) []trimStream {
	out := make([]trimStream, 0, len(streams))
	for _, stream := range streams {
		if stream.Kind == kind {
			out = append(out, stream)
		}
	}
	return out
}

var trimResolution = regexp.MustCompile(`^[0-9]+x([0-9]+)$`)
var trimVideoCodecs = regexp.MustCompile(`avc1|hvc1|hev1|mp4v`)

func trimHeight(track *trimTrack) int {
	m := trimResolution.FindStringSubmatch(track.attrs["RESOLUTION"])
	if m == nil {
		return 0
	}
	n, _ := strconv.Atoi(m[1])
	return n
}

func (p *trimPlan) classifyTrimTracks(i *trimInspection) error {
	var videos, noVideo, alternate []*trimTrack
	var probes = map[*trimTrack]trimProbe{}
	for _, track := range p.source.tracks {
		if track.kind == "subtitle" {
			p.subs = append(p.subs, track)
			continue
		}
		if track.kind != "video" && track.kind != "audio" {
			return api.ErrUnproven
		}
		input, err := i.piece(track.fragments[:1])
		if err != nil {
			return err
		}
		probe, err := i.probe(input, trimStreamFields)
		input.File.Close()
		if err != nil {
			return err
		}
		probes[track] = probe
		switch {
		case track.kind == "audio":
			alternate = append(alternate, track)
		case len(streamsOfKind(probe.Streams, "video")) == 0:
			noVideo = append(noVideo, track)
		default:
			videos = append(videos, track)
		}
	}
	if len(videos) == 0 {
		return api.Fail(422, "This recording has no video track to trim.")
	}
	for _, track := range noVideo {
		if !slices.ContainsFunc(alternate, func(a *trimTrack) bool {
			return slices.EqualFunc(a.fragments, track.fragments, func(a, b media.Row) bool { return a["asset"].JS() == b["asset"].JS() })
		}) {
			return api.Fail(422, "This recording has an audio-only variant that is not one of its audio tracks, so a copy could lose audio.")
		}
		p.omitted = append(p.omitted, trimOmitted{track, "omit-duplicate"})
	}
	slices.SortStableFunc(videos, func(a, b *trimTrack) int {
		return cmp.Or(cmp.Compare(trimHeight(b), trimHeight(a)),
			cmp.Compare(streamsOfKind(probes[b].Streams, "video")[0].Height, streamsOfKind(probes[a].Streams, "video")[0].Height),
			cmp.Compare(api.Number(b.attrs["BANDWIDTH"]), api.Number(a.attrs["BANDWIDTH"])))
	})
	p.top = videos[0]
	top := probes[p.top].Streams
	p.video = streamsOfKind(top, "video")[0]
	mux := streamsOfKind(top, "audio")
	layout := func(t *trimTrack) string {
		list := []any{}
		for _, stream := range streamsOfKind(probes[t].Streams, "audio") {
			list = append(list, []any{stream.Codec, stream.Channels, stream.Tags.Language})
		}
		raw, _ := jsjson.Marshal(list)
		return string(raw)
	}
	for _, track := range videos[1:] {
		if layout(track) != layout(p.top) {
			return api.Fail(422, "Lower-quality versions of this recording carry different audio, so they cannot be merged into one copy.")
		}
		if !sameTrimAttr(track, p.top, "AUDIO") || !sameTrimAttr(track, p.top, "SUBTITLES") {
			return api.Fail(422, "Versions of this recording use different audio or subtitle groups.")
		}
		p.omitted = append(p.omitted, trimOmitted{track, "omit-rung"})
	}
	if err := p.validateTrimVideo(top, mux, alternate); err != nil {
		return err
	}
	if len(mux) == 1 {
		p.mux = &mux[0]
	}
	for _, track := range alternate {
		streams := probes[track].Streams
		audio := streamsOfKind(streams, "audio")
		if len(audio) != 1 || len(streamsOfKind(streams, "video")) != 0 {
			return api.Fail(422, "Audio track “"+trimTrackLabel(track)+"” has an unsupported layout.")
		}
		p.audio = append(p.audio, trimAudio{track, audio[0]})
	}
	allAudio := p.audioStreams()
	for _, audio := range allAudio {
		if !slices.Contains([]string{"aac", "mp3", "mp2", "ac3", "eac3"}, audio.Codec) {
			codec := audio.Codec
			if codec == "" {
				codec = "unknown"
			}
			return api.Fail(422, "Audio codec "+codec+" cannot be trimmed.")
		}
		if audio.Channels < 1 || audio.Channels > 6 {
			return api.Fail(422, "Trimming supports audio with up to six channels.")
		}
	}
	for _, audio := range p.audio {
		a := audio.track
		if expected := a.attrs["CHANNELS"]; expected != "" && expected != strconv.Itoa(audio.stream.Channels) {
			return api.Fail(422, "Audio track “"+trimTrackLabel(a)+"” declares channels that do not match its media.")
		}
		if !trimGroupMatches(p.top, "AUDIO", a) {
			return api.Fail(422, "This recording has audio tracks outside its video’s audio group.")
		}
	}
	for _, track := range p.subs {
		if !trimGroupMatches(p.top, "SUBTITLES", track) {
			return api.Fail(422, "This recording has subtitles outside its video’s subtitle group.")
		}
		row := track.fragments[0]
		bytes, err := i.trim.archiveBytes(i.ctx, i.claim, row["asset"].JS())
		if err != nil {
			return err
		}
		if row["key_asset"].Truthy() || trimContainer(bytes) != "webvtt" {
			return api.Fail(422, "Only WebVTT text subtitles can be kept in a trimmed copy; bitmap or IMSC subtitles are not supported.")
		}
	}
	for _, track := range append(slices.Clone(alternate), p.subs...) {
		if len(track.sections) != len(p.top.sections) {
			return api.Fail(422, "Tracks of this recording have different capture breaks, so they cannot be aligned.")
		}
	}
	p.data = len(streamsOfKind(top, "data")) > 0
	return nil
}

func sameTrimAttr(a, b *trimTrack, key string) bool {
	x, hasA := a.attrs[key]
	y, hasB := b.attrs[key]
	return x == y && hasA == hasB
}

func trimGroupMatches(top *trimTrack, name string, alternate *trimTrack) bool {
	group, found := top.attrs[name]
	expect, has := alternate.attrs["GROUP-ID"]
	return group == expect && found == has
}

func trimTrackLabel(t *trimTrack) string {
	if value, exists := t.attrs["NAME"]; exists {
		return value
	}
	return "unnamed"
}

func (p *trimPlan) validateTrimVideo(top, mux []trimStream, alternate []*trimTrack) error {
	v, attrs := p.video, p.top.attrs
	switch {
	case v.Codec != "h264":
		codec := v.Codec
		if codec == "" {
			codec = "an unknown codec"
		}
		return api.Fail(422, "Trimming supports H.264 video; this recording uses "+codec+".")
	case v.Pixel != "yuv420p" && v.Pixel != "yuvj420p":
		return api.Fail(422, "Trimming supports 8-bit 4:2:0 SDR video only.")
	case v.Transfer == "smpte2084" || v.Transfer == "arib-std-b67" || attrs["VIDEO-RANGE"] == "PQ" || attrs["VIDEO-RANGE"] == "HLG":
		return api.Fail(422, "HDR recordings cannot be trimmed yet; the original is unchanged.")
	case slices.Contains([]string{"tt", "bb", "tb", "bt"}, v.FieldOrder):
		return api.Fail(422, "Interlaced recordings cannot be trimmed yet; the original is unchanged.")
	case v.Captions != 0 || attrs["CLOSED-CAPTIONS"] != "" && attrs["CLOSED-CAPTIONS"] != "NONE":
		return api.Fail(422, "This recording has embedded closed captions that a re-encoded copy cannot keep.")
	case v.Width <= 0 || v.Height <= 0 || v.Width > 3840 || v.Height > 2160:
		return api.Fail(422, "Trimming supports video up to 3840×2160.")
	case len(streamsOfKind(top, "subtitle")) != 0:
		return api.Fail(422, "This recording has embedded bitmap or teletext subtitles that trimming cannot keep.")
	case len(mux) > 1:
		return api.Fail(422, "Several audio streams inside one video track are not supported for trimming.")
	case len(mux) > 0 && len(alternate) > 0:
		return api.Fail(422, "This recording mixes built-in and alternate audio, which trimming does not support.")
	}
	return nil
}

func (p *trimPlan) audioStreams() []trimStream {
	out := make([]trimStream, 0, len(p.audio)+1)
	if p.mux != nil {
		out = append(out, *p.mux)
	}
	for _, a := range p.audio {
		out = append(out, a.stream)
	}
	return out
}

func trimOffsets(rows []media.Row) []float64 {
	out := make([]float64, 1, len(rows)+1)
	for _, row := range rows {
		out = append(out, out[len(out)-1]+api.Number(row["duration"].JS()))
	}
	return out
}

func (p *trimPlan) trimBoundaries(i *trimInspection) error {
	sectionStarts := []float64{0}
	for _, section := range p.top.sections {
		offsets := trimOffsets(section)
		sectionStarts = append(sectionStarts, sectionStarts[len(sectionStarts)-1]+offsets[len(offsets)-1])
	}
	requested := p.preview.Requested
	if requested.Start >= sectionStarts[len(sectionStarts)-1] {
		return api.Fail(400, "The start is after the end of this recording.")
	}
	for requested.Start >= sectionStarts[p.section+1] {
		p.section++
	}
	p.offset = sectionStarts[p.section]
	endOfSection := sectionStarts[p.section+1]
	last := p.section == len(p.top.sections)-1
	if requested.End > endOfSection+1e-6 && !last {
		return api.Fail(422, "Choose a range inside one continuous part of this recording. It has a capture break at "+trimTime(endOfSection)+".")
	}
	section := p.top.sections[p.section]
	offsets := trimOffsets(section)
	p.timeBase, p.fps = trimSettingNumber(p.video.TimeBase), trimSettingNumber(p.video.AverageRate)
	if p.fps == 0 {
		p.fps = trimSettingNumber(p.video.Rate)
	}
	if p.timeBase <= 0 || p.fps < 1 || p.fps > 120 {
		return api.Fail(422, "This recording has an unsupported frame rate.")
	}
	nominal := 1 / p.timeBase / p.fps
	p.preview.FrameDuration = nominal * p.timeBase
	head, err := i.frames(section[:min(len(section), 2)])
	if err != nil {
		return err
	}
	if len(head) == 0 {
		return api.Fail(422, "The recording has no decodable video at the start of this part.")
	}
	p.basePTS = head[0].pts
	boundary := func(pts int64) trimBoundary {
		return trimBoundary{Time: p.timeOf(pts), Frame: int64(trimRound(float64(pts-p.basePTS) / nominal)), Section: p.section, pts: pts}
	}
	start, from, err := p.locateTrimFrame(i, section, offsets, requested.Start, nominal)
	if err != nil {
		return err
	}
	p.preview.Start, p.from = boundary(start), from
	var end int64
	if requested.End >= endOfSection-1e-6 {
		tail, err := i.frames(section[max(0, len(section)-2):])
		if err != nil {
			return err
		}
		if len(tail) == 0 {
			return api.Fail(422, "The end of this part has no decodable video.")
		}
		lastPTS := tail[len(tail)-1].pts
		gap := nominal
		if len(tail) > 1 {
			gap = float64(lastPTS - tail[len(tail)-2].pts)
		}
		end = lastPTS + int64(trimRound(gap))
		p.to = (float64(lastPTS) + gap/2) * p.timeBase
		p.preview.End.EndOfRecording = last
	} else {
		end, p.to, err = p.locateTrimFrame(i, section, offsets, requested.End, nominal)
		if err != nil {
			return err
		}
	}
	p.preview.End.trimBoundary = boundary(end)
	p.preview.Duration = p.preview.End.Time - p.preview.Start.Time
	if p.preview.Duration < 1-1e-6 {
		return api.Fail(400, "Keep at least one second in the copy.")
	}
	if p.preview.Duration > 14400+1e-6 {
		return api.Fail(400, "Keep at most four hours in one copy.")
	}
	return nil
}

func (p *trimPlan) timeOf(pts int64) float64 { return p.offset + float64(pts-p.basePTS)*p.timeBase }

func (p *trimPlan) locateTrimFrame(i *trimInspection, rows []media.Row, offsets []float64, at, nominal float64) (int64, float64, error) {
	frag := 0
	for frag < len(rows)-1 && at-p.offset >= offsets[frag+1] {
		frag++
	}
	from, to := max(0, frag-1), min(len(rows)-1, frag+1)
	for range 4 {
		frames, err := i.frames(rows[from : to+1])
		if err != nil {
			return 0, 0, err
		}
		index := -1
		for n, frame := range frames {
			if p.timeOf(frame.pts) <= at+1e-6 {
				index = n
			}
		}
		earlier := index <= 0 && from > 0 || index < 0 && from == 0 && len(frames) == 0
		later := index >= len(frames)-1 && to < len(rows)-1
		if !earlier && !later {
			index = max(0, index)
			pts := frames[index].pts
			cut := float64(pts) - nominal/2
			if index > 0 {
				cut = float64(frames[index-1].pts+pts) / 2
			}
			return pts, cut * p.timeBase, nil
		}
		if earlier {
			from = max(0, from-1)
		}
		if later {
			to = min(len(rows)-1, to+1)
		}
	}
	return 0, 0, api.Fail(422, "Lantern could not find decodable frames at this position.")
}

func (p *trimPlan) trimWindows(i *trimInspection) error {
	tracks := []*trimTrack{p.top}
	for _, audio := range p.audio {
		tracks = append(tracks, audio.track)
	}
	tracks = append(tracks, p.subs...)
	rel0, rel1 := p.preview.Start.Time-p.offset, p.preview.End.Time-p.offset
	fragments := 0
	for _, t := range tracks {
		rows := t.sections[p.section]
		at := trimOffsets(rows)
		a, b := 0, len(rows)-1
		for a < len(rows)-1 && at[a+1] <= rel0-2 {
			a++
		}
		for b > 0 && at[b] >= rel1+2 {
			b--
		}
		low, high := max(0, a-1), min(len(rows), b+2)
		p.windows[t] = rows[low:high]
		fragments += high - low
		if t == p.top && !slices.ContainsFunc(p.windows[t], func(r media.Row) bool { return r["starts_at"].IsNull() }) {
			wall := api.Number(rows[low]["starts_at"].JS()) + (p.preview.Start.Time-(p.offset+at[low]))*1000
			p.wallStart = &wall
		}
		for _, row := range p.windows[t] {
			f, err := i.trim.openTrimAsset(i.ctx, i.claim, row["asset"].JS())
			if err != nil {
				return err
			}
			info, err := f.Stat()
			f.Close()
			if err != nil {
				return err
			}
			p.sourceBytes += info.Size()
			if p.sourceBytes > i.trim.trimSourceBudget() {
				return api.Fail(413, "This range needs more temporary space than Lantern allows for one trim. Choose a shorter range.")
			}
		}
	}
	times := trimOffsets(p.windows[p.top])
	seconds := times[len(times)-1]
	if seconds == 0 {
		seconds = 1
	}
	videoBytes := float64(p.sourceBytes) * (float64(len(p.windows[p.top])) / float64(fragments))
	rate := max(1_000_000, videoBytes*8/seconds)
	audioRate := 0
	for _, audio := range p.audioStreams() {
		audioRate += trimAudioBitrate(audio.Channels)
	}
	p.preview.EstimatedBytes = int64(math.Ceil((min(rate*1.5, 30_000_000)+float64(audioRate))*p.preview.Duration/8 + 65536))
	return nil
}

func trimAudioBitrate(channels int) int {
	if channels <= 1 {
		return 96000
	}
	if channels <= 2 {
		return 160000
	}
	return 384000
}

func trimRound(value float64) float64 { return math.Floor(value + 0.5) }

func trimTime(seconds float64) string {
	if seconds < 0 || math.IsNaN(seconds) || math.IsInf(seconds, 0) {
		return "0:00.000"
	}
	ms := int64(trimRound(seconds * 1000))
	hour, minute, tail := ms/3600000, (ms%3600000)/60000, fmt.Sprintf("%02d.%03d", (ms%60000)/1000, ms%1000)
	if hour == 0 {
		return fmt.Sprintf("%d:%s", minute, tail)
	}
	return fmt.Sprintf("%d:%02d:%s", hour, minute, tail)
}

func (p *trimPlan) describeTrim() error {
	name := func(track *trimTrack) string {
		if text := track.attrs["NAME"]; text != "" {
			return text
		}
		if track.kind == "video" {
			if height := trimHeight(track); height != 0 {
				return fmt.Sprintf("%dp video", height)
			}
			if track.attrs["CODECS"] == "" || trimVideoCodecs.MatchString(track.attrs["CODECS"]) {
				return "Video"
			}
			return "Audio-only version"
		}
		kind := "Audio"
		if track.kind == "subtitle" {
			kind = "Subtitles"
		}
		return fmt.Sprintf("%s %d", kind, slices.Index(p.source.tracks, track)+1)
	}
	describe := func(t *trimTrack, kind, action, detail string) trimDescription {
		pick := func(key string) *string {
			if value, found := t.attrs[key]; found {
				return &value
			}
			return nil
		}
		return trimDescription{kind, name(t), pick("LANGUAGE"), pick("CHARACTERISTICS"), action, detail}
	}
	size := fmt.Sprintf("%d×%d", p.video.Width, p.video.Height)
	detail := "Re-encoded as H.264 at the source’s " + size
	if p.mux != nil {
		detail += " with its built-in audio re-encoded as AAC"
	}
	p.preview.Tracks = []trimDescription{describe(p.top, "video", "encode", detail+".")}
	sourceTracks := []string{p.top.id}
	for _, a := range p.audio {
		detail := fmt.Sprintf("Re-encoded as %d-channel AAC; name, language and roles are kept exactly.", a.stream.Channels)
		p.preview.Tracks = append(p.preview.Tracks, describe(a.track, "audio", "encode", detail))
		sourceTracks = append(sourceTracks, a.track.id)
	}
	for _, t := range p.subs {
		p.preview.Tracks = append(p.preview.Tracks, describe(t, "subtitle", "retime", "WebVTT text kept as written and retimed to the new start."))
		sourceTracks = append(sourceTracks, t.id)
	}
	rungs := false
	for _, action := range []string{"omit-rung", "omit-duplicate"} {
		for _, omit := range p.omitted {
			if omit.action != action {
				continue
			}
			kind, detail := "audio", "Audio-only fallback not recreated; the same audio stays available as an audio track."
			if action == "omit-rung" {
				rungs, kind, detail = true, "video", "Lower-quality version not recreated; the copy offers one quality."
			}
			p.preview.Tracks = append(p.preview.Tracks, describe(omit.track, kind, action, detail))
		}
	}
	plan := &p.preview
	from, to := trimTime(plan.Start.Time), trimTime(plan.End.Time)
	ending := ""
	if plan.End.EndOfRecording {
		ending = " (the end of the recording)"
	}
	plan.Notes = []string{
		"Lantern re-encodes the chosen frames into a new recording. Re-encoding can reduce picture quality slightly; the original keeps its media, quality versions, details and everyone’s viewing history.",
		"The copy starts on the frame shown at " + from + " and stops before the frame shown at " + to + ending + ".",
		"The copy has its own viewing position and history, and the same sharing and content limits as the original.",
	}
	if p.data {
		plan.Notes = append(plan.Notes, "Timed metadata in the video track (such as ad markers) is not copied.")
	}
	if rungs {
		plan.Notes = append(plan.Notes, "Only one quality, "+size+", is saved; lower versions are not recreated.")
	}
	if len(p.top.sections) > 1 {
		plan.Notes = append(plan.Notes, "This recording has capture breaks; the copy stays within one continuous part.")
	}
	plan.Title = truncateDVREpisodeText(tunerRowText(p.source.row, "title") + " · " + from + "–" + to)
	plan.Video = trimOutputVideo{p.video.Width, p.video.Height, trimRound(p.fps*1000) / 1000, "H.264", "SDR"}
	plan.FrameEstimate = int64(trimRound(plan.Duration * p.fps))
	signatures := make([]any, 0, len(plan.Tracks))
	for _, t := range plan.Tracks {
		signatures = append(signatures, []any{t.Kind, t.Name, t.Language, t.Characteristics, t.Action})
	}
	key, err := jsjson.Marshal([]any{p.source.revision, p.section, plan.Start.pts, plan.End.pts})
	if err != nil {
		return err
	}
	p.rangeKey = digestText(string(key))
	raw, err := jsjson.Marshal([]any{"lantern-trim-v1", p.source.revision, p.source.permissions, p.section,
		plan.Start.pts, plan.End.pts, plan.End.EndOfRecording, plan.Title, signatures, sourceTracks})
	plan.Confirmation = digestText(string(raw))
	return err
}
