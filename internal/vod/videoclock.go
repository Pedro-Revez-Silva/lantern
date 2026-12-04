package vod

import (
	"math"
	"math/big"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/mediaproc"
)

const (
	MessageNoVideoClock    = "This source has no usable video clock."
	messageFinalUnverified = "The final video picture could not be verified within the processing limit. Try Original or reopen playback."
	messageEndUnverified   = "The video end could not be verified within the processing limit. Try Original or reopen playback."
	packetEntries          = "packet=stream_index,pts,pts_time,duration_time"
	frameEntries           = "frame=best_effort_timestamp,best_effort_timestamp_time,duration_time,pkt_duration_time"
)

var durationTag = regexp.MustCompile(`^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$`)

type Failure struct {
	Status  int
	Message string
}

func (f *Failure) Error() string { return f.Message }

type Reader func(args []string, strict bool) ([]byte, error)

func RejectFinalPictureDiagnostics(diagnostics []byte) error {
	if len(diagnostics) != 0 {
		return &Failure{503, messageFinalUnverified}
	}
	return nil
}

type Object = *jsjson.Object

func field(value any, key string) (any, bool) {
	object, ok := value.(Object)
	if !ok || object == nil {
		return nil, false
	}
	return object.Get(key)
}

func optional(value any, key string) any {
	got, _ := field(value, key)
	return got
}

func strictlyEqual(a any, aPresent bool, b any, bPresent bool) bool {
	if !aPresent || !bPresent {
		return aPresent == bPresent
	}
	switch x := a.(type) {
	case nil:
		return b == nil
	case float64:
		y, ok := b.(float64)
		return ok && x == y
	case string:
		y, ok := b.(string)
		return ok && x == y
	case bool:
		y, ok := b.(bool)
		return ok && x == y
	}
	return false
}

func jsString(value any, present bool) string {
	if !present {
		return "undefined"
	}
	return JSString(value)
}

func JSString(value any) string {
	switch v := value.(type) {
	case Object:
		return "[object Object]"
	case []any:
		parts := make([]string, len(v))
		for i, element := range v {
			if element != nil {
				parts[i] = JSString(element)
			}
		}
		return strings.Join(parts, ",")
	}
	return api.JSString(value)
}

func Truthy(value any) bool {
	switch v := value.(type) {
	case nil:
		return false
	case bool:
		return v
	case float64:
		return v != 0 && !math.IsNaN(v)
	case string:
		return v != ""
	}
	return true
}

func ClockSeconds(value any) (float64, bool) {
	switch v := value.(type) {
	case float64:
		return v, finite(v)
	case string:
		if jsstring.Trim(v) == "" {
			return 0, false
		}
		n := api.Number(v)
		return n, finite(n)
	}
	return 0, false
}

func numbers(text string) []float64 {
	parts := strings.Split(text, "/")
	out := make([]float64, len(parts))
	for i, part := range parts {
		out[i] = api.Number(part)
	}
	return out
}

func at(list []float64, i int) float64 {
	if i < len(list) {
		return list[i]
	}
	return math.NaN()
}

func ParseJSON(output []byte) (any, error) {
	return jsjson.Parse(jsstring.Decode(output))
}

func arrayOf(value any, key string) ([]any, bool) {
	list, ok := optional(value, key).([]any)
	return list, ok
}

func readArgs(interval string) []string {
	return []string{"-v", "error", "-protocol_whitelist", "file,pipe", "-read_intervals", interval, "-show_packets", "-show_entries", packetEntries, "-of", "json"}
}

func frameArgs(interval string, index float64) []string {
	return []string{"-v", "error", "-protocol_whitelist", "file,pipe", "-read_intervals", interval, "-select_streams", strconv.FormatInt(int64(index), 10), "-show_frames", "-show_entries", frameEntries, "-of", "json"}
}

func packetAndFrameArgs(interval string, index float64) []string {
	return []string{"-v", "error", "-err_detect", "explode", "-protocol_whitelist", "file,pipe", "-read_intervals", interval,
		"-select_streams", num(index), "-show_packets", "-show_frames", "-show_entries", "packet=pts,flags,duration_time:" + frameEntries, "-of", "json"}
}

func picturePacketsArgs(interval string, index float64) []string {
	return []string{"-v", "error", "-protocol_whitelist", "file,pipe", "-read_intervals", interval,
		"-select_streams", num(index), "-show_packets", "-show_entries", "packet=pts", "-of", "json"}
}

func movTailRows(output []byte) (packets, frames []any, count int, err error) {
	parsed, err := ParseJSON(output)
	if err != nil {
		return nil, nil, 0, err
	}
	rows, _ := arrayOf(parsed, "packets_and_frames")
	for _, row := range rows {
		switch optional(row, "type") {
		case "packet":
			count++
			flags, ok := optional(row, "flags").(string)
			if !ok || strings.Contains(flags, "C") {
				return nil, nil, 0, &Failure{503, messageFinalUnverified}
			}
			if !strings.Contains(flags, "D") {
				packets = append(packets, row)
			}
		case "frame":
			frames = append(frames, row)
		}
	}
	return packets, frames, count, nil
}

func MetadataArgs() []string {
	return []string{"-v", "error", "-protocol_whitelist", "file,pipe", "-show_streams", "-show_format", "-of", "json"}
}

type clockReader struct {
	read  Reader
	video any
}

func (c clockReader) packets(interval string) ([]any, error) {
	output, err := c.read(readArgs(interval), false)
	if err != nil {
		return nil, err
	}
	parsed, err := ParseJSON(output)
	if err != nil {
		return nil, err
	}
	if _, isObject := parsed.(Object); !isObject && parsed == nil {
		return nil, &Failure{500, "the packet listing is null"}
	}
	list, ok := arrayOf(parsed, "packets")
	if !ok {
		return nil, nil
	}
	return list, nil
}

func (c clockReader) ofVideo(rows []any) []any {
	index, present := field(c.video, "index")
	var kept []any
	for _, row := range rows {
		got, gotPresent := field(row, "stream_index")
		if strictlyEqual(got, gotPresent, index, present) {
			kept = append(kept, row)
		}
	}
	return kept
}

func indexKey(value any, present bool) string {
	if !present {
		return "u"
	}
	switch v := value.(type) {
	case nil:
		return "n"
	case float64:
		return "f" + jsjson.FormatNumber(v)
	case string:
		return "s" + v
	case bool:
		return "b" + jsString(v, true)
	}
	return ""
}

type orderedEnds struct {
	keys   []string
	values map[string]float64
}

func newEnds() *orderedEnds { return &orderedEnds{values: map[string]float64{}} }

func (o *orderedEnds) set(key string, value float64) {
	if _, ok := o.values[key]; !ok {
		o.keys = append(o.keys, key)
	}
	o.values[key] = value
}

func (o *orderedEnds) max() float64 {
	m := math.Inf(-1)
	for _, key := range o.keys {
		m = jsMax(m, o.values[key])
	}
	return m
}

func jsMax(a, b float64) float64 {
	if math.IsNaN(a) || math.IsNaN(b) {
		return math.NaN()
	}
	return math.Max(a, b)
}

func unique(values []float64) []float64 {
	var out []float64
	for _, v := range values {
		seen := false
		for _, o := range out {
			if o == v || (math.IsNaN(o) && math.IsNaN(v)) {
				seen = true
			}
		}
		if !seen {
			out = append(out, v)
		}
	}
	return out
}

func sourceTicks(point any, tb []float64) (float64, bool) {
	value, ok := point.(float64)
	if !ok || !safeInteger(value) || len(tb) != 2 {
		return 0, false
	}
	for _, n := range tb {
		if !safeInteger(n) || n <= 0 {
			return 0, false
		}
	}
	n := new(big.Int).Mul(big.NewInt(int64(value)), big.NewInt(int64(tb[0])))
	n.Mul(n, big.NewInt(ClockRate))
	d := big.NewInt(int64(tb[1]))
	magnitude := new(big.Int).Abs(n)
	magnitude.Add(magnitude, new(big.Int).Quo(d, big.NewInt(2)))
	magnitude.Quo(magnitude, d)
	if n.Sign() < 0 {
		magnitude.Neg(magnitude)
	}
	result, _ := new(big.Float).SetInt(magnitude).Float64()
	return result, safeInteger(result)
}

func VideoClock(metadata, video any, verifyTail bool, read Reader) (Clock, error) {
	c := clockReader{read: read, video: video}
	format := optional(metadata, "format")
	origin, ok := ClockSeconds(optional(format, "start_time"))
	if !ok {
		origin = 0
	}
	timeBase := optional(video, "time_base")
	if timeBase == nil {
		timeBase = "0/1"
	}
	tb := numbers(JSString(timeBase))
	tick := at(tb, 0) / at(tb, 1)
	first, haveFirst := ClockSeconds(optional(video, "start_time"))
	if !haveFirst {
		head, err := c.packets("%+#128")
		if err != nil {
			return Clock{}, err
		}
		for _, p := range c.ofVideo(head) {
			if pts, ok := ClockSeconds(optional(p, "pts_time")); ok {
				if !haveFirst || pts < first || math.IsNaN(pts) {
					first = pts
				}
				haveFirst = true
			}
		}
	}
	if !haveFirst {
		return Clock{}, &Failure{409, MessageNoVideoClock}
	}
	streams, ok := arrayOf(metadata, "streams")
	if !ok {
		return Clock{}, &Failure{500, "metadata streams are not a list"}
	}
	tracks := []any{video}
	for _, s := range streams {
		kind, present := field(s, "codec_type")
		if strictlyEqual(kind, present, "audio", true) {
			tracks = append(tracks, s)
		}
	}
	declaredEnd := func(i int) (float64, bool) {
		stream := tracks[i]
		start, haveStart := first, true
		if i != 0 {
			start, haveStart = ClockSeconds(optional(stream, "start_time"))
		}
		span, haveSpan := ClockSeconds(optional(stream, "duration"))
		if haveStart && haveSpan && span > 0 {
			return start + span, true
		}
		return 0, false
	}
	formatName, namePresent := field(format, "format_name")
	formats := strings.Split(jsString(formatName, namePresent), ",")
	transport := slices.Contains(formats, "mpegts")
	rate := optional(video, "avg_frame_rate")
	if !Truthy(rate) {
		rate = optional(video, "r_frame_rate")
	}
	if !Truthy(rate) {
		rate = "24/1"
	}
	ratio := numbers(JSString(rate))
	denominator := at(ratio, 1)
	if denominator == 0 || math.IsNaN(denominator) {
		denominator = 1
	}
	period := denominator / at(ratio, 0)
	finish := func(clock Clock) (Clock, error) {
		if !verifyTail || transport || clock.End <= clock.videoEnd() {
			return clock, nil
		}
		end := clock.videoEnd()/ClockRate + origin
		starts := unique([]float64{math.Max(0, end-2), math.Max(0, clock.videoEnd()/ClockRate-2)})
		final := func(rows []any, frame, reachedEnd bool) *Clock {
			if len(rows) == 0 {
				return nil
			}
			observedEnd, last := math.Inf(-1), math.Inf(-1)
			previous := math.Inf(-1)
			for _, row := range rows {
				var point any
				var length float64
				var haveLength bool
				if frame {
					point = optional(row, "best_effort_timestamp")
					duration := optional(row, "duration_time")
					if duration == nil {
						duration = optional(row, "pkt_duration_time")
					}
					length, haveLength = ClockSeconds(duration)
				} else {
					point = optional(row, "pts")
					length, haveLength = ClockSeconds(optional(row, "duration_time"))
				}
				ticks, ok := sourceTicks(point, tb)
				if !ok {
					return nil
				}
				step := period
				if haveLength && length > 0 {
					step = length
				}
				observedEnd = jsMax(observedEnd, ticks/ClockRate+step)
				if ticks > last {
					previous, last = last, ticks
				} else if ticks < last {
					previous = math.Max(previous, ticks)
				}
			}
			close := func(a, b float64) bool { return math.Abs(a-b) <= (clock.Slack+2)/ClockRate }
			clippedPacketDuration := reachedEnd && slices.Contains(formats, "mov") && first > 0 &&
				close(observedEnd+first, end) && close((2*last-previous)/ClockRate, end)
			if (close(observedEnd, end) || clippedPacketDuration) && last/ClockRate < end {
				held := clock
				lastFrame := last - Round(origin*ClockRate)
				held.LastFrame = &lastFrame
				return &held
			}
			return nil
		}
		codec, present := field(video, "codec_name")
		packetCodec := strictlyEqual(codec, present, "h264", true) || strictlyEqual(codec, present, "hevc", true)
		strictMOV := packetCodec && slices.Contains(formats, "mov")
		if packetCodec && !strictMOV {
			for _, start := range starts {
				rows, err := c.packets(jsjson.FormatNumber(start) + "%+#4096")
				if err != nil {
					return Clock{}, err
				}
				if value := final(c.ofVideo(rows), false, false); value != nil {
					return *value, nil
				}
			}
		}
		index, indexPresent := field(video, "index")
		selector, integral := index.(float64)
		if !indexPresent || !integral || selector < 0 || !safeInteger(selector) {
			return Clock{}, &Failure{503, mediaproc.MessageNotConverted}
		}
		for _, start := range starts {
			interval := num(start) + "%+#4096"
			if strictMOV {
				output, err := read(packetAndFrameArgs(interval, selector), true)
				if err != nil {
					return Clock{}, err
				}
				packets, frames, count, err := movTailRows(output)
				if err != nil {
					return Clock{}, err
				}
				if value := final(packets, false, count < 4096); value != nil {
					last := math.Inf(-1)
					for _, frame := range frames {
						at, ok := sourceTicks(optional(frame, "best_effort_timestamp"), tb)
						if !ok {
							return Clock{}, &Failure{503, messageFinalUnverified}
						}
						last = math.Max(last, at)
					}
					if last-Round(origin*ClockRate) == *value.LastFrame {
						return *value, nil
					}
				}
				continue
			}
			output, err := read(frameArgs(interval, selector), false)
			if err != nil {
				return Clock{}, err
			}
			info, err := ParseJSON(output)
			if err != nil {
				return Clock{}, err
			}
			if info == nil {
				return Clock{}, &Failure{500, "the frame listing is null"}
			}
			if frames, ok := arrayOf(info, "frames"); ok {
				if value := final(frames, true, false); value != nil {
					return *value, nil
				}
			}
		}
		return Clock{}, &Failure{503, messageFinalUnverified}
	}
	var declared []float64
	all := true
	for i := range tracks {
		end, ok := declaredEnd(i)
		if !ok {
			all = false
		} else {
			declared = append(declared, end)
		}
	}
	if !transport && all {
		highest := math.Inf(-1)
		for _, end := range declared {
			highest = jsMax(highest, end)
		}
		clock, err := WholeClock(origin, first, declared[0], tick, highest)
		if err != nil {
			return Clock{}, err
		}
		return finish(clock)
	}
	var candidates []float64
	if transport {
		highest := math.Inf(-1)
		for _, end := range declared {
			highest = jsMax(highest, end)
		}
		candidates = append(candidates, highest)
	}
	tagValue := optional(optional(video, "tags"), "DURATION")
	if tagValue == nil {
		tagValue = ""
	}
	if match := durationTag.FindStringSubmatch(JSString(tagValue)); match != nil {
		candidates = append(candidates, api.Number(match[1])*3600+api.Number(match[2])*60+api.Number(match[3]))
	}
	if duration, ok := ClockSeconds(optional(format, "duration")); ok {
		candidates = append(candidates, duration)
	}
	var starts []float64
	for _, n := range candidates {
		if n > 0 {
			starts = append(starts, math.Max(0, n-2), math.Max(0, n+origin-2))
		}
	}
	videoIndex, videoPresent := field(video, "index")
	lastPacket := func(rows []any) float64 {
		last := math.Inf(-1)
		for _, row := range rows {
			at, ok := sourceTicks(optional(row, "pts"), tb)
			if !ok {
				return math.Inf(-1)
			}
			last = math.Max(last, at)
		}
		return last
	}
	for _, start := range unique(starts) {
		if !finite(start) || start > clockMaximum {
			continue
		}
		packets, err := c.packets(jsjson.FormatNumber(start) + "%+#4096")
		if err != nil {
			return Clock{}, err
		}
		if len(packets) == 0 || len(packets) >= 4096 {
			continue
		}
		ends := newEnds()
		for i, track := range tracks {
			if end, ok := declaredEnd(i); ok {
				index, present := field(track, "index")
				ends.set(indexKey(index, present), end)
			}
		}
		observed := newEnds()
		for _, p := range packets {
			streamIndex, streamPresent := field(p, "stream_index")
			tracked := false
			for _, track := range tracks {
				index, present := field(track, "index")
				tracked = tracked || strictlyEqual(index, present, streamIndex, streamPresent)
			}
			if !tracked {
				continue
			}
			pts, havePts := ClockSeconds(optional(p, "pts_time"))
			declaredLength, haveDeclared := ClockSeconds(optional(p, "duration_time"))
			length, haveLength := 0.0, false
			switch {
			case haveDeclared && declaredLength > 0:
				length, haveLength = declaredLength, true
			case strictlyEqual(streamIndex, streamPresent, videoIndex, videoPresent):
				length, haveLength = period, true
			}
			if havePts && haveLength && finite(length) && length > 0 {
				key := indexKey(streamIndex, streamPresent)
				previous, seen := observed.values[key]
				if !seen {
					previous = math.Inf(-1)
				}
				observed.set(key, jsMax(previous, pts+length))
			}
		}
		for _, key := range observed.keys {
			ends.set(key, observed.values[key])
		}
		if transport && len(observed.keys) == 0 {
			continue
		}
		if end, ok := ends.values[indexKey(videoIndex, videoPresent)]; ok && end > first {
			clock, err := WholeClock(origin, first, end, tick, ends.max())
			if err != nil {
				return Clock{}, err
			}
			if transport && clock.End > clock.videoEnd() {
				last := lastPacket(c.ofVideo(packets))
				if selector, ok := videoIndex.(float64); !finite(last) && ok && selector >= 0 && safeInteger(selector) {
					for _, at := range unique([]float64{math.Max(0, end-2), math.Max(0, end-origin-2)}) {
						output, err := read(picturePacketsArgs(num(at)+"%+#4096", selector), false)
						if err != nil {
							return Clock{}, err
						}
						parsed, err := ParseJSON(output)
						if err != nil {
							return Clock{}, err
						}
						rows, _ := arrayOf(parsed, "packets")
						if len(rows) < 4096 {
							last = lastPacket(rows)
							if finite(last) {
								break
							}
						}
					}
				}
				if finite(last) {
					stamp := last - Round(origin*ClockRate)
					clock.LastFrame = &stamp
				}
			}
			return finish(clock)
		}
	}
	return Clock{}, &Failure{503, messageEndUnverified}
}
